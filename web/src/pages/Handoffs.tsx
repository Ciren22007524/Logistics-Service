import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, qs, type ShipmentStatus } from '../api';
import { Badge, ErrorBox, Loading, StatusBadge, Time, useAction, useAsync } from '../components/ui';
import { encodeCsv } from '../csv';

const PAGE_SIZE = 30;
const MAX_BATCH_SIZE = 100;

interface Candidate {
  id: string;
  external_ref: string;
  tracking_number: string;
  carrier_code: string;
  carrier_account_id: string;
  account_name: string;
  tenant_name: string;
}

interface Batch {
  id: string;
  tenant_name: string;
  carrier_code: string;
  account_name: string;
  created_at: string;
  created_by: string;
}

const ITEM_STATUS = { PENDING: '待點交', HANDED_OVER: '已交寄', MISSING: '缺件' };
type ItemStatus = keyof typeof ITEM_STATUS;

interface Item {
  shipment_id: string;
  external_ref: string;
  tracking_number: string;
  status: ItemStatus;
  carrier_status: ShipmentStatus;
  checked_at: string | null;
  checked_by: string | null;
}

export function HandoffsPage() {
  const navigate = useNavigate();
  const action = useAction();
  const [q, setQ] = useState('');
  const [candidatePage, setCandidatePage] = useState(0);
  const [batchPage, setBatchPage] = useState(0);
  const [selected, setSelected] = useState<Candidate[]>([]);
  const candidates = useAsync(
    () => api<{ data: Candidate[]; has_more: boolean }>(
      `/admin/api/handoffs/candidates${qs({ q, offset: String(candidatePage * PAGE_SIZE) })}`,
    ),
    [q, candidatePage],
  );
  const batches = useAsync(
    () => api<{ data: (Batch & { total: number; pending: number; missing: number })[]; has_more: boolean }>(
      `/admin/api/handoffs${qs({ offset: String(batchPage * PAGE_SIZE) })}`,
    ),
    [batchPage],
  );

  const create = () => action.run(async () => {
    const batch = await api<{ id: string }>('/admin/api/handoffs', {
      method: 'POST', json: { shipment_ids: selected.map((item) => item.id) },
    });
    navigate(`/handoffs/${batch.id}`);
  });

  const selectedAccount = selected[0]?.carrier_account_id;
  return (
    <div className="stack">
      <div className="page-head">
        <h1>交寄交接清單</h1>
        <button disabled={action.busy || candidates.loading} onClick={() => { setSelected([]); candidates.reload(); batches.reload(); }}>
          重新整理
        </button>
      </div>
      <section className="stack" aria-label="可加入清單的託運單">
        <div className="page-head">
          <div>
            <h2>可加入清單的託運單</h2>
            <div className="sub">每批最多 {MAX_BATCH_SIZE} 筆，使用同一租戶的物流商帳號。</div>
          </div>
          <button className="primary" disabled={action.busy || selected.length === 0} onClick={() => void create()}>
            建立清單（{selected.length} 筆）
          </button>
        </div>
        <form className="row" onSubmit={(event) => {
          event.preventDefault();
          setQ(String(new FormData(event.currentTarget).get('q') ?? '').trim());
          setCandidatePage(0);
        }}>
          <input name="q" aria-label="搜尋可加入清單的託運單" placeholder="外部編號或託運單號" maxLength={100} />
          <button disabled={action.busy || candidates.loading}>搜尋</button>
          {selected.length > 0 && <button type="button" disabled={action.busy} onClick={() => setSelected([])}>清除勾選</button>}
        </form>
        <ErrorBox error={candidates.error} />
        {action.view}
        {candidates.loading ? <Loading /> : !candidates.error && candidates.data && (
          <>
            <div className="table-wrap">
              <table>
                <thead><tr><th>選取</th><th>外部編號</th><th>託運單號</th><th>租戶／物流商帳號</th></tr></thead>
                <tbody>
                  {candidates.data.data.map((item) => {
                    const checked = selected.some((entry) => entry.id === item.id);
                    return (
                      <tr key={item.id}>
                        <td>
                          <input type="checkbox" checked={checked} aria-label={`選取 ${item.external_ref}`}
                            disabled={action.busy || Boolean(selectedAccount && selectedAccount !== item.carrier_account_id) ||
                              (!checked && selected.length >= MAX_BATCH_SIZE)}
                            onChange={(event) => {
                              const include = event.target.checked;
                              setSelected((current) => include ? [...current, item] : current.filter((entry) => entry.id !== item.id));
                            }} />
                        </td>
                        <td><Link to={`/shipments/${item.id}`}>{item.external_ref}</Link></td>
                        <td className="mono">{item.tracking_number}</td>
                        <td>{item.tenant_name} · {item.account_name}<div className="muted">{item.carrier_code}</div></td>
                      </tr>
                    );
                  })}
                  {candidates.data.data.length === 0 && <tr><td colSpan={4}>沒有可加入清單的託運單</td></tr>}
                </tbody>
              </table>
            </div>
            <Pagination page={candidatePage} hasMore={candidates.data.has_more} onPage={setCandidatePage} />
          </>
        )}
      </section>
      <section className="stack" aria-label="已建交接清單">
        <h2>已建交接清單</h2>
        <ErrorBox error={batches.error} />
        {batches.loading ? <Loading /> : !batches.error && batches.data && (
          <>
            <div className="table-wrap">
              <table>
                <thead><tr><th>批次</th><th>租戶／物流商帳號</th><th>進度</th><th>建立時間</th></tr></thead>
                <tbody>
                  {batches.data.data.map((batch) => (
                    <tr key={batch.id}>
                      <td><Link to={`/handoffs/${batch.id}`}>{batch.id.slice(0, 8)}</Link></td>
                      <td>{batch.tenant_name} · {batch.account_name}</td>
                      <td>{batch.total - batch.pending}/{batch.total} 筆已登記{batch.missing > 0 && ` · 缺件 ${batch.missing} 筆`}</td>
                      <td><Time value={batch.created_at} /></td>
                    </tr>
                  ))}
                  {batches.data.data.length === 0 && <tr><td colSpan={4}>尚無交接清單</td></tr>}
                </tbody>
              </table>
            </div>
            <Pagination page={batchPage} hasMore={batches.data.has_more} onPage={setBatchPage} />
          </>
        )}
      </section>
    </div>
  );
}

function Pagination({ page, hasMore, onPage }: { page: number; hasMore: boolean; onPage: (page: number) => void }) {
  if (page === 0 && !hasMore) return null;
  return (
    <div className="row">
      <button disabled={page === 0} onClick={() => onPage(page - 1)}>上一頁</button>
      <span>第 {page + 1} 頁</span>
      <button disabled={!hasMore} onClick={() => onPage(page + 1)}>下一頁</button>
    </div>
  );
}

export function HandoffDetailPage() {
  const { id } = useParams();
  const path = `/admin/api/handoffs/${id}`;
  const { data, loading, error, setData, reload } = useAsync(() => api<Batch & { items: Item[] }>(path), [path]);
  const [filter, setFilter] = useState<ItemStatus | ''>('');
  const action = useAction();

  const check = (item: Item, status: 'HANDED_OVER' | 'MISSING') => action.run(async () => {
    const result = await api<Pick<Item, 'status' | 'checked_at' | 'checked_by'>>(`${path}/items/${item.shipment_id}`, {
      method: 'PATCH', json: { status },
    });
    setData((current) => current && {
      ...current,
      items: current.items.map((entry) => entry.shipment_id === item.shipment_id ? {
        ...entry, status: result.status, checked_at: result.checked_at, checked_by: result.checked_by,
      } : entry),
    });
  }, status === 'HANDED_OVER' ? '已登記交寄' : '已登記缺件');

  if (loading) return <Loading />;
  if (error || !data) return <ErrorBox error={error} />;

  const download = () => {
    const csv = encodeCsv([
      ['批次編號', '租戶', '物流商帳號', '外部編號', '託運單號', '交接狀態', '點交時間', '點交人員'],
      ...data.items.map((item) => [
        data.id, data.tenant_name, data.account_name, item.external_ref,
        /^0\d+$/.test(item.tracking_number) ? `'${item.tracking_number}` : item.tracking_number,
        ITEM_STATUS[item.status], item.checked_at, item.checked_by,
      ]),
    ]);
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `handoff-${data.id}.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const filtered = data.items.filter((item) => !filter || item.status === filter);
  const handed = data.items.filter((item) => item.status === 'HANDED_OVER').length;
  const missing = data.items.filter((item) => item.status === 'MISSING').length;
  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <div className="sub"><Link to="/handoffs">交寄交接清單</Link></div>
          <h1>交接批次 {data.id.slice(0, 8)}</h1>
          <div className="sub">{data.tenant_name} · {data.account_name} · {data.carrier_code}</div>
          <div className="muted">{data.created_by} · <Time value={data.created_at} /></div>
        </div>
        <div className="row">
          <button onClick={reload} disabled={action.busy}>重新整理</button>
          <button onClick={download} disabled={action.busy}>下載交寄清單 CSV</button>
        </div>
      </div>
      <div className="row">
        <span>已交寄 {handed} 筆 · 缺件 {missing} 筆 · 待點交 {data.items.length - handed - missing} 筆</span>
        <select aria-label="篩選點交狀態" value={filter} onChange={(event) => setFilter(event.target.value as ItemStatus | '')}>
          <option value="">全部貨件</option>
          {Object.entries(ITEM_STATUS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      <div aria-live="polite">{action.view}</div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>託運單</th><th>物流商狀態</th><th>點交</th><th>處理</th></tr></thead>
          <tbody>
            {filtered.map((item) => (
              <tr key={item.shipment_id}>
                <td><Link to={`/shipments/${item.shipment_id}`}>{item.external_ref}</Link><div className="mono">{item.tracking_number}</div></td>
                <td><StatusBadge status={item.carrier_status} /></td>
                <td>
                  <Badge tone={item.status === 'MISSING' ? 'warn' : item.status === 'HANDED_OVER' ? 'ok' : ''}>{ITEM_STATUS[item.status]}</Badge>
                  {item.checked_at && <div>{item.checked_by} · <Time value={item.checked_at} /></div>}
                </td>
                <td>
                  {item.status === 'PENDING' && <div className="row">
                    <button className="small" disabled={action.busy} onClick={() => void check(item, 'HANDED_OVER')}>確認交寄</button>
                    <button className="small" disabled={action.busy} onClick={() => void check(item, 'MISSING')}>標記缺件</button>
                  </div>}
                </td>
              </tr>
            ))}
            {filtered.length === 0 && <tr><td colSpan={4}>沒有符合條件的貨件</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
