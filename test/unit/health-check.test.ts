import { randomBytes } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Snapshot } from '../../src/metrics/snapshot.js';

const base: Snapshot = {
  shipmentsByStatus: {},
  submittedLastHour: 0,
  failedLastHour: 0,
  submitFailureRatio: 0,
  stuckCreated: 0,
  outboxDue: 0,
  outboxOldestDueSeconds: 0,
  outboxPendingTotal: 0,
  outboxDead: 0,
  callbacksUnprocessed: 0,
  callbacksOldestUnprocessedSeconds: 0,
  callbackLatencyP95Seconds: 0,
  callbacksRejectedLastHour: 0,
  queueJobs: {},
  collectedAt: 0,
};

describe('health-check thresholds', () => {
  let evaluate: typeof import('../../src/workers/health-check.js').evaluate;
  let t: import('../../src/config.js').Config;

  beforeAll(async () => {
    Object.assign(process.env, { APP_ENV: 'test', CREDENTIALS_ENC_KEYS: randomBytes(32).toString('base64') });
    ({ evaluate } = await import('../../src/workers/health-check.js'));
    t = (await import('../../src/config.js')).config();
  });

  const kinds = (s: Partial<Snapshot>) => evaluate({ ...base, ...s }, t).map((f) => f.kind);

  it('一切正常：沒有告警', () => {
    expect(kinds({})).toEqual([]);
  });

  it('建單失敗率：超過門檻才告警，樣本太少不判斷', () => {
    expect(kinds({ submittedLastHour: 7, failedLastHour: 3, submitFailureRatio: 0.3 })).toContain('submit_failure_ratio');
    expect(kinds({ submittedLastHour: 9, failedLastHour: 1, submitFailureRatio: 0.1 })).not.toContain('submit_failure_ratio');
    // 只有 4 筆樣本，就算全失敗也不判斷（預設至少 10 筆）
    expect(kinds({ submittedLastHour: 0, failedLastHour: 4, submitFailureRatio: 1 })).not.toContain('submit_failure_ratio');
  });

  it('webhook 堆積：筆數或等待時間任一超過', () => {
    expect(kinds({ outboxDue: 100 })).toContain('outbox_backlog');
    expect(kinds({ outboxDue: 3, outboxOldestDueSeconds: 301 })).toContain('outbox_backlog');
    expect(kinds({ outboxDue: 99, outboxOldestDueSeconds: 299 })).not.toContain('outbox_backlog');
    // 排程中的重試（PENDING 但還沒到時間）不算堆積
    expect(kinds({ outboxPendingTotal: 5000 })).toEqual([]);
  });

  it('DEAD、回調積壓、回調延遲、驗簽失敗、佇列積壓、卡單', () => {
    expect(kinds({ outboxDead: 1 })).toEqual(['outbox_dead']);
    expect(kinds({ callbacksUnprocessed: 2, callbacksOldestUnprocessedSeconds: 600 })).toEqual(['callback_backlog']);
    expect(kinds({ callbackLatencyP95Seconds: 120 })).toEqual(['callback_latency']);
    expect(kinds({ callbacksRejectedLastHour: 20 })).toEqual(['callback_rejected']);
    expect(kinds({ queueJobs: { 'submit-shipment': { waiting: 300, delayed: 200, active: 1, failed: 0 } } })).toEqual(['queue_backlog']);
    expect(kinds({ queueJobs: { 'submit-shipment': { waiting: 499, delayed: 0, active: 0, failed: 9999 } } })).toEqual([]);
    expect(kinds({ stuckCreated: 10 })).toEqual(['stuck_created']);
  });

  it('告警訊息帶數字，方便直接看懂', () => {
    const [f] = evaluate({ ...base, submittedLastHour: 8, failedLastHour: 4, submitFailureRatio: 4 / 12 }, t);
    expect(f!.message).toBe('最近 1 小時建單失敗率 33.3%（4/12）');
  });
});

describe('carrier API metrics wrapper', () => {
  it('記錄結果與錯誤類型，其他屬性照舊', async () => {
    const { instrument } = await import('../../src/carriers/carrier.registry.js');
    const { carrierRequests } = await import('../../src/metrics/registry.js');
    const { RetryableError } = await import('../../src/carriers/errors.js');
    let calls = 0;
    const fake = {
      code: 'MOCK',
      displayName: 'x',
      async createShipment() {
        calls++;
        return { trackingNumber: '1', carrierShipmentId: null, labelAvailable: true, raw: {} };
      },
      async getLabel() {
        throw new RetryableError('timeout');
      },
    } as unknown as import('../../src/carriers/carrier.interface.js').CarrierAdapter;
    const w = instrument(fake) as typeof fake;
    await w.createShipment({} as never, {} as never);
    await expect(w.getLabel({} as never, {} as never)).rejects.toBeInstanceOf(RetryableError);
    expect(calls).toBe(1);
    expect(w.code).toBe('MOCK');
    const values = (await carrierRequests.get()).values;
    expect(values).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ labels: { carrier: 'MOCK', operation: 'createShipment', outcome: 'ok' }, value: 1 }),
        expect.objectContaining({ labels: { carrier: 'MOCK', operation: 'getLabel', outcome: 'retryable' }, value: 1 }),
      ]),
    );
  });
});
