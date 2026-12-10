/** 獨立 Worker 程序：API 與 Worker 分開部署時使用（API 端設 RUN_WORKER=false）。 */
import { closeDb } from './infra/db/pool.js';
import { closeQueues } from './infra/queue/queues.js';
import { closeRedis } from './infra/redis.js';
import { createServer, type Server } from 'node:http';
import { config } from './config.js';
import { logger } from './lib/logger.js';
import { checkMetricsAccess, renderMetrics } from './metrics/endpoint.js';
import { startWorkers } from './workers/runtime.js';

/**
 * 獨立 Worker 的 /metrics：只輸出這個程序自己的計數（物流商 API、webhook 投遞、建單結果）。
 * 業務指標（堆積、延遲、失敗率）由 API 的 /metrics 統一輸出，這裡不重複。
 */
function startMetricsServer(): Server | null {
  const c = config();
  if (!c.WORKER_METRICS_PORT) return null;
  const server = createServer(async (req, res) => {
    if (req.method !== 'GET' || req.url?.split('?')[0] !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    const access = checkMetricsAccess(req.headers.authorization);
    if (access !== 'ok') {
      res.writeHead(access === 'disabled' ? 404 : 401).end();
      return;
    }
    const { contentType, body } = await renderMetrics(false);
    res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-store' }).end(body);
  });
  server.listen(c.WORKER_METRICS_PORT, c.HOST, () =>
    logger.info({ url: `http://${c.HOST}:${c.WORKER_METRICS_PORT}/metrics` }, 'worker metrics listening'),
  );
  return server;
}

async function main() {
  const workers = await startWorkers();
  const metrics = startMetricsServer();
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'worker shutting down');
    metrics?.close();
    await workers.stop();
    await closeQueues();
    await closeRedis();
    await closeDb();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal({ err }, 'worker failed to start');
  process.exit(1);
});
