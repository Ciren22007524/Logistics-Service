import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { newRedisConnection } from '../redis.js';

export const QUEUE = {
  submitShipment: 'submit-shipment',
  fetchLabel: 'fetch-label',
  processCallback: 'process-callback',
  pollTracking: 'poll-tracking',
  scheduled: 'scheduled',
} as const;

export interface SubmitShipmentJob { shipmentId: string }
export interface FetchLabelJob { shipmentId: string }
export interface ProcessCallbackJob { callbackId: string }
export interface PollTrackingJob { shipmentId: string }

const queues = new Map<string, Queue>();
/** 我們自己建給 Queue 用的 Redis 連線；BullMQ 不會關掉外部傳入的連線，要自己關 */
const connections: Redis[] = [];

export function queue<T = unknown>(name: string): Queue<T> {
  let q = queues.get(name);
  if (!q) {
    const connection = newRedisConnection();
    connections.push(connection);
    q = new Queue(name, {
      connection,
      defaultJobOptions: { removeOnComplete: 1000, removeOnFail: 5000 },
    });
    queues.set(name, q);
  }
  return q as Queue<T>;
}

/**
 * jobId 固定：同一筆 shipment 的同類任務在佇列中只會有一個（可重入、不重複）。
 * BullMQ 的 jobId 不可含冒號。
 */
export async function enqueueSubmit(shipmentId: string, delayMs = 0, attempt = 0): Promise<void> {
  await queue<SubmitShipmentJob>(QUEUE.submitShipment).add(
    'submit',
    { shipmentId },
    { jobId: `submit-${shipmentId}-${attempt}`, delay: delayMs, attempts: 1 },
  );
}

export async function enqueueFetchLabel(shipmentId: string, attempt = 0, delayMs = 0): Promise<void> {
  await queue<FetchLabelJob>(QUEUE.fetchLabel).add(
    'label',
    { shipmentId },
    {
      jobId: `label-${shipmentId}-${attempt}`,
      delay: delayMs,
      attempts: 5,
      backoff: { type: 'exponential', delay: 30_000 },
    },
  );
}

/** 後台「重新取標籤」：強制重抓並覆蓋 */
export async function enqueueFetchLabelForce(shipmentId: string): Promise<void> {
  await queue<FetchLabelJob>(QUEUE.fetchLabel).add(
    'label-force',
    { shipmentId },
    { deduplication: { id: `label-force-${shipmentId}` }, attempts: 3, backoff: { type: 'exponential', delay: 30_000 } },
  );
}

export async function enqueueCallback(callbackId: string): Promise<void> {
  await queue<ProcessCallbackJob>(QUEUE.processCallback).add(
    'callback',
    { callbackId },
    { jobId: `cb-${callbackId}`, attempts: 8, backoff: { type: 'exponential', delay: 10_000 } },
  );
}

/** 重啟同一個失敗任務。任務已清理時，以固定 ID 補排。 */
export async function requeueCallback(callbackId: string): Promise<boolean> {
  const job = await queue<ProcessCallbackJob>(QUEUE.processCallback).getJob(`cb-${callbackId}`);
  if (!job) {
    await enqueueCallback(callbackId);
    return true;
  }
  if (!(await job.isFailed())) return false;
  try {
    await job.retry('failed', { resetAttemptsMade: true, resetAttemptsStarted: true });
    return true;
  } catch (error) {
    if (await job.isFailed()) throw error;
    return false;
  }
}

export async function enqueuePoll(shipmentId: string, bucket: string): Promise<void> {
  await queue<PollTrackingJob>(QUEUE.pollTracking).add(
    'poll',
    { shipmentId },
    { jobId: `poll-${shipmentId}-${bucket}`, attempts: 2, backoff: { type: 'fixed', delay: 60_000 } },
  );
}

export async function closeQueues(): Promise<void> {
  await Promise.all([...queues.values()].map((q) => q.close()));
  queues.clear();
  // 沒關的話程序不會結束（一次性指令會卡住）
  await Promise.all(connections.splice(0).map((c) => c.quit().catch(() => c.disconnect())));
}
