import { useLocation } from 'react-router-dom';
import type { ShipmentStatus } from '../api';
import { ErrorBox, Loading, Time, useAsync } from '../components/ui';

const PUBLIC_STATUS: Record<ShipmentStatus, string> = {
  CREATED: '備貨中',
  LABEL_PENDING: '備貨中',
  READY_TO_SHIP: '待交寄',
  PICKED_UP: '已交寄',
  IN_TRANSIT: '運送中',
  OUT_FOR_DELIVERY: '配送中',
  ARRIVED_AT_STORE: '已到店，可取貨',
  DELIVERED: '已完成配送',
  EXCEPTION: '配送異常',
  RETURNING: '退回途中',
  RETURNED: '已退回',
  CANCELLED: '已取消',
  FAILED: '配送尚未安排',
};

const INVALID_LINK = '追蹤連結無效、已到期或已撤銷。請向寄件方索取新的連結。';

function TrackingResult({ token }: { token: string }) {
  const { data, error, loading, reload } = useAsync(async () => {
    let response: Response;
    try {
      response = await fetch('/public/tracking', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
        credentials: 'omit',
        cache: 'no-store',
      });
    } catch {
      throw new Error('暫時無法載入配送狀態，請稍後重試。');
    }
    if (response.status === 404) throw new Error(INVALID_LINK);
    if (!response.ok) throw new Error('暫時無法載入配送狀態，請稍後重試。');
    return await response.json() as { status: ShipmentStatus; updated_at: string };
  }, [token]);

  return (
    <>
      {loading ? <Loading /> : error ? <ErrorBox error={error} /> : data && (
        <div aria-live="polite">
          <h2>{PUBLIC_STATUS[data.status]}</h2>
          <div className="muted">狀態更新 <Time value={data.updated_at} /></div>
        </div>
      )}
      <button disabled={loading} onClick={reload}>重新整理狀態</button>
    </>
  );
}

export function PublicTrackingPage() {
  const token = useLocation().hash.slice(1);
  return (
    <main className="login-wrap">
      <div className="card login-card stack">
        <h1>配送進度</h1>
        {/^[A-Za-z0-9_-]{43}$/.test(token) ? <TrackingResult key={token} token={token} /> : <ErrorBox error={INVALID_LINK} />}
      </div>
    </main>
  );
}
