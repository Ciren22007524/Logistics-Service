import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, qs, STATUS_LABEL, type ShipmentStatus } from '../api';
import { ErrorBox, Loading, StatusBadge, Time, useAction, useAsync } from '../components/ui';

interface Candidate {
  id: string;
  external_ref: string;
  status: ShipmentStatus;
  carrier_code: string;
  tenant_name: string;
  last_progress_at: string;
}

interface Comparison {
  current_status: ShipmentStatus;
  carrier_status: ShipmentStatus | null;
  carrier_code: string | null;
  occurred_at: string | null;
  result: 'unknown' | 'match' | 'advance' | 'review';
  can_sync: boolean;
}

const RESULT = {
  unknown: '物流商沒有回傳可判讀的狀態',
  match: '狀態一致',
  advance: '物流商已有可同步的新狀態',
  review: '時間或狀態轉換需要人工確認',
};

export function TrackingReconciliationPage() {
  const [page, setPage] = useState(0);
  const { data, error, loading, reload } = useAsync(
    () => api<{ stale_hours: number; data: Candidate[]; has_more: boolean }>(
      `/admin/api/tracking-reconciliation${qs({ offset: String(page * 30) })}`,
    ),
    [page],
  );
  const [comparisons, setComparisons] = useState<Record<string, Comparison>>({});
  const action = useAction();

  const changePage = (value: number) => {
    setComparisons({});
    setPage(value);
  };
  const compare = (id: string) => action.run(async () => {
    const result = await api<Comparison>(`/admin/api/tracking-reconciliation/${id}/compare`, { method: 'POST', json: {} });
    setComparisons((current) => ({ ...current, [id]: result }));
  });
  const sync = async (id: string) => {
    if (await action.run(
      () => api(`/admin/api/tracking-reconciliation/${id}/sync`, { method: 'POST', json: {} }),
      '已排程同步，稍後可重新整理',
    )) {
      setComparisons((current) => ({ ...current, [id]: { ...current[id]!, can_sync: false } }));
    }
  };

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>追蹤差異檢查</h1>
          {data && <div className="sub">超過 {data.stale_hours} 小時未推進狀態的可查詢託運單</div>}
        </div>
        <button disabled={loading || action.busy} onClick={() => { setComparisons({}); reload(); }}>重新整理</button>
      </div>
      <ErrorBox error={error} />
      {action.view}
      {loading ? <Loading /> : !error && data && (
        <>
          <div className="table-wrap">
            <table>
              <thead><tr><th>託運單</th><th>本地狀態</th><th>最近進度</th><th>比對結果</th><th>操作</th></tr></thead>
              <tbody>
                {data.data.map((item) => {
                  const result = comparisons[item.id];
                  return (
                    <tr key={item.id}>
                      <td><Link to={`/shipments/${item.id}`}>{item.external_ref}</Link><div className="muted">{item.tenant_name} · {item.carrier_code}</div></td>
                      <td><StatusBadge status={result?.current_status ?? item.status} /></td>
                      <td><Time value={item.last_progress_at} /></td>
                      <td>
                        {result && <>
                          <div>{RESULT[result.result]}</div>
                          <div className="muted">
                            {result.carrier_status ? STATUS_LABEL[result.carrier_status] : result.carrier_code ?? '—'} · <Time value={result.occurred_at} />
                          </div>
                        </>}
                      </td>
                      <td className="row">
                        <button className="small" disabled={action.busy} onClick={() => void compare(item.id)}>查物流商</button>
                        {result?.can_sync && <button className="small" disabled={action.busy} onClick={() => void sync(item.id)}>排程同步</button>}
                      </td>
                    </tr>
                  );
                })}
                {data.data.length === 0 && <tr><td colSpan={5}>沒有待檢查的託運單</td></tr>}
              </tbody>
            </table>
          </div>
          {(page > 0 || data.has_more) && (
            <div className="row">
              <button disabled={page === 0 || action.busy} onClick={() => changePage(page - 1)}>上一頁</button>
              <span>第 {page + 1} 頁</span>
              <button disabled={!data.has_more || action.busy} onClick={() => changePage(page + 1)}>下一頁</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
