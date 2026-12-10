import { config } from '../config.js';
import { carrierDuration, carrierRequests } from '../metrics/registry.js';
import type { CarrierAdapter } from './carrier.interface.js';
import { EcpayCvsAdapter } from './ecpay-cvs/ecpay-cvs.adapter.js';
import { toCarrierError } from './errors.js';
import { MockAdapter } from './mock/mock.adapter.js';

/** 會打物流商 API 的方法：記錄耗時與結果（ok 或錯誤類型） */
const MEASURED = ['createShipment', 'getLabel', 'cancelShipment', 'queryTracking'] as const;

/** 包一層量測，不改 adapter 本身；其他屬性與方法透過原型鏈照舊使用 */
export function instrument(adapter: CarrierAdapter): CarrierAdapter {
  const wrapped: CarrierAdapter = Object.create(adapter);
  for (const op of MEASURED) {
    if (typeof adapter[op] !== 'function') continue;
    const original = adapter[op].bind(adapter) as (...args: unknown[]) => Promise<unknown>;
    const measured = async (...args: unknown[]) => {
      const end = carrierDuration.startTimer({ carrier: adapter.code, operation: op });
      try {
        const result = await original(...args);
        carrierRequests.inc({ carrier: adapter.code, operation: op, outcome: 'ok' });
        return result;
      } catch (err) {
        carrierRequests.inc({ carrier: adapter.code, operation: op, outcome: toCarrierError(err).kind.toLowerCase() });
        throw err;
      } finally {
        end();
      }
    };
    Object.defineProperty(wrapped, op, { value: measured });
  }
  return wrapped;
}

/** carrier code → adapter。新增物流商：實作 CarrierAdapter 並在這裡註冊。 */
export class CarrierRegistry {
  private readonly adapters = new Map<string, CarrierAdapter>();

  register(adapter: CarrierAdapter): this {
    this.adapters.set(adapter.code, instrument(adapter));
    return this;
  }

  get(code: string): CarrierAdapter {
    const a = this.adapters.get(code.toUpperCase());
    if (!a) throw new Error(`unknown carrier ${code}`);
    return a;
  }

  find(code: string): CarrierAdapter | undefined {
    return this.adapters.get(code.toUpperCase());
  }

  list(): CarrierAdapter[] {
    return [...this.adapters.values()];
  }
}

let registry: CarrierRegistry | undefined;

export function carriers(): CarrierRegistry {
  if (!registry) {
    registry = new CarrierRegistry().register(new EcpayCvsAdapter());
    if (config().mockCarrierEnabled) registry.register(new MockAdapter(config().PUBLIC_BASE_URL));
  }
  return registry;
}

export function setCarrierRegistry(r: CarrierRegistry): void {
  registry = r;
}
