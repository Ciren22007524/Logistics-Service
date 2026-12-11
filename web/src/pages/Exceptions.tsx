import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, qs } from '../api';
import { Badge, ErrorBox, Loading, Time, useAction, useAsync } from '../components/ui';

const ITEMS = {
  shipment: { title: '建單失敗', action: '重新建單', endpoint: (id: string) => `/shipments/${id}/retry` },
  webhook: { title: 'Webhook 重試用盡', action: '重送 Webhook', endpoint: (id: string) => `/outbox/${id}/redeliver?only_dead=true` },
  label: { title: '標籤取得失敗', action: '重新取標籤', endpoint: (id: string) => `/shipments/${id}/refetch-label` },
  callback: { title: '物流商回調異常', action: '重新處理回調', endpoint: (id: string) => `/callbacks/${id}/retry` },
};
type Kind = keyof typeof ITEMS;
type Assignment = '' | 'unassigned' | 'mine' | 'tracked';

const STATE = { open: '待處理', pending: '等待重試結果', recovered: '已恢復', closed: '已結束' };
const ACTIVITY = { claim: '認領案件', release: '釋出案件', note: '新增備註', retry: '要求重試' };

const activityPath = ({ kind, id }: Pick<ExceptionItem, 'kind' | 'id'>) => `/admin/api/exceptions/${kind}/${id}/activity`;

interface ExceptionItem {
  kind: Kind;
  id: string;
  tenant_name: string | null;
  shipment_id: string | null;
  external_ref: string | null;
  description: string;
  attempt_count: number | null;
  can_retry: boolean;
  last_error: string | null;
  last_attempt_at: string | null;
  created_at: string;
  case_id: string | null;
  case_state: keyof typeof STATE | null;
  owner_name: string | null;
  is_mine: boolean;
  is_overdue: boolean;
  last_follow_up_at: string | null;
  attention_since: string | null;
}

interface ActivityItem {
  key: string;
  action: keyof typeof ACTIVITY;
  actor_name: string;
  note: string | null;
  created_at: string;
}

function CaseActivity({ item, onClose, onRecorded }: {
  item: ExceptionItem;
  onClose: () => void;
  onRecorded: () => void;
}) {
  const [page, setPage] = useState(0);
  const [note, setNote] = useState('');
  const action = useAction();
  const path = activityPath(item);
  const { data, loading, error, reload } = useAsync(
    () => api<{ data: ActivityItem[]; has_more: boolean }>(`${path}${qs({ offset: String(page * 30) })}`),
    [path, page],
  );
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (await action.run(() => api(path, { method: 'POST', json: { action: 'note', note } }), '已儲存備註')) {
      setNote('');
      onRecorded();
      if (page === 0) reload();
      else setPage(0);
    }
  };
  return (
    <section className="card stack" aria-label="案件處理紀錄">
      <div className="page-head">
        <h2>處理紀錄 · {item.kind === 'webhook' ? `evt_${item.id}` : item.external_ref ?? item.id}</h2>
        <button onClick={onClose}>關閉紀錄</button>
      </div>
      <ErrorBox error={error} />
      {loading ? <Loading /> : !error && data && (
        <>
          {data.data.length === 0 && <div className="muted">沒有處理紀錄</div>}
          {data.data.map((entry) => (
            <div key={entry.key}>
              <strong>{ACTIVITY[entry.action]}</strong> · {entry.actor_name} · <Time value={entry.created_at} />
              {entry.note && <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{entry.note}</div>}
            </div>
          ))}
          {(page > 0 || data.has_more) && (
            <div className="row">
              <button disabled={page === 0 || action.busy} onClick={() => setPage(page - 1)}>較新紀錄</button>
              <button disabled={!data.has_more || action.busy} onClick={() => setPage(page + 1)}>較早紀錄</button>
            </div>
          )}
        </>
      )}
      <form className="stack" onSubmit={(event) => void submit(event)}>
        <label className="field">
          處理備註
          <textarea value={note} onChange={(event) => setNote(event.target.value)} rows={3} maxLength={2000} required />
        </label>
        <div className="row"><button disabled={action.busy || !note.trim()}>新增備註</button></div>
      </form>
      <div aria-live="polite">{action.view}</div>
    </section>
  );
}

type BatchResult = Pick<ExceptionItem, 'id' | 'kind'> & {
  result: 'eligible' | 'queued' | 'skipped' | 'error';
  reason: string | null;
};

const BATCH_RESULT = { eligible: '可重試', queued: '已排程', skipped: '已略過', error: '待確認' };
const itemKey = ({ id, kind }: Pick<ExceptionItem, 'id' | 'kind'>) => `${kind}:${id}`;

function BatchRetry({ selected, onDone }: { selected: ExceptionItem[]; onDone: () => void }) {
  const action = useAction();
  const [result, setResult] = useState<BatchResult[] | null>(null);
  const [executed, setExecuted] = useState(false);
  if (selected.length === 0) return null;
  const labels = new Map(selected.map((item) => [itemKey(item), item.kind === 'webhook' ? `evt_${item.id}` : item.external_ref ?? item.id]));
  const eligible = result?.filter((item) => item.result === 'eligible') ?? [];
  const run = async (mode: 'preview' | 'queue') => {
    const items = (mode === 'preview' ? selected : eligible).map(({ id, kind }) => ({ id, kind }));
    if (await action.run(async () => {
      const response = await api<{ data: BatchResult[] }>('/admin/api/exceptions/batch-retry', {
        method: 'POST', json: { mode, items },
      });
      setResult((previous) => mode === 'preview' ? response.data : [
        ...response.data,
        ...(previous?.filter((item) => item.result === 'skipped') ?? []),
      ]);
      setExecuted(mode === 'queue');
    }) && mode === 'queue') onDone();
  };

  return (
    <section className="card stack" aria-label="批次重試">
      <div className="row">
        <strong>已選取 {selected.length} 筆</strong>
        <button disabled={action.busy} onClick={() => void run('preview')}>預覽批次重試</button>
        {result && !executed && (
          <button className="primary" disabled={action.busy || eligible.length === 0} onClick={() => void run('queue')}>
            確認排程 {eligible.length} 筆
          </button>
        )}
      </div>
      {action.view}
      {result && (
        <ul>
          {result.map((item) => (
            <li key={itemKey(item)}>
              {labels.get(itemKey(item))} · {BATCH_RESULT[item.result]}{item.reason && ` · ${item.reason}`}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

const PAGE_SIZE = 30;

export function ExceptionsPage() {
  const [kind, setKind] = useState<Kind | ''>('');
  const [page, setPage] = useState(0);
  const [assignment, setAssignment] = useState<Assignment>('');
  const [overdue, setOverdue] = useState(false);
  const [activity, setActivity] = useState<ExceptionItem | null>(null);
  const [selection, setSelection] = useState<ExceptionItem[]>([]);
  const { data, error, loading, reload } = useAsync(
    () => api<{ data: ExceptionItem[]; has_more: boolean; overdue_hours: number }>(
      `/admin/api/exceptions${qs({ kind, assignment, overdue: overdue ? 'true' : undefined,
        offset: String(page * PAGE_SIZE), limit: String(PAGE_SIZE) })}`,
    ),
    [kind, page, assignment, overdue],
  );
  const action = useAction();

  const updateOwnership = async (item: ExceptionItem, change: 'claim' | 'release') => {
    const ok = await action.run(
      () => api(activityPath(item), { method: 'POST', json: { action: change } }),
      change === 'claim' ? '已認領案件' : '已釋出案件',
    );
    if (ok) {
      setActivity(null);
      if (page === 0) reload();
      else setPage(0);
    }
  };

  const retry = async (item: ExceptionItem) => {
    const { action: label, endpoint } = ITEMS[item.kind];
    const ok = await action.run(
      () => api(`/admin/api${endpoint(item.id)}`, { method: 'POST', json: {} }),
      `已排程${label}`,
    );
    if (!ok) return;
    setActivity(null);
    if (item.is_mine && assignment !== 'mine' && !overdue) {
      setAssignment('mine');
      setPage(0);
      return;
    }
    if (page === 0) reload();
    else setPage(0);
  };

  return (
    <div className="stack">
      <div className="page-head">
        <h1>物流異常</h1>
        <div className="row">
          <select
            aria-label="異常類型"
            value={kind}
            disabled={loading || action.busy}
            onChange={(event) => {
              setKind(event.target.value as Kind | '');
              setPage(0);
              setActivity(null);
              setSelection([]);
              action.setMessage(null);
            }}
          >
            <option value="">全部異常</option>
            {Object.entries(ITEMS).map(([key, item]) => <option key={key} value={key}>{item.title}</option>)}
          </select>
          <select
            aria-label="案件篩選"
            value={assignment}
            disabled={loading || action.busy}
            onChange={(event) => {
              setAssignment(event.target.value as Assignment);
              setPage(0);
              setActivity(null);
              setSelection([]);
              action.setMessage(null);
            }}
          >
            <option value="">全部待處理</option>
            <option value="unassigned">未認領</option>
            <option value="mine">我的案件</option>
            <option value="tracked">有處理紀錄</option>
          </select>
          <label className="check">
            <input type="checkbox" aria-label="只看逾時" checked={overdue} disabled={loading || action.busy}
              onChange={(event) => {
                setOverdue(event.target.checked);
                setPage(0);
                setActivity(null);
                setSelection([]);
                action.setMessage(null);
              }} />
            只看逾時{data && `（${data.overdue_hours} 小時）`}
          </label>
          <button disabled={loading || action.busy} onClick={() => { setActivity(null); reload(); }}>重新整理</button>
        </div>
      </div>
      <ErrorBox error={error} />
      <div aria-live="polite">{action.view}</div>
      <BatchRetry key={selection.map(itemKey).join(',')} selected={selection} onDone={reload} />
      {activity && <CaseActivity key={activity.case_id} item={activity} onClose={() => setActivity(null)} onRecorded={() => {
        if (overdue) setSelection((current) => current.filter((item) => itemKey(item) !== itemKey(activity)));
        reload();
      }} />}
      {loading ? <Loading /> : !error && data && (
        <>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>批次</th>
                  <th>異常</th>
                  <th>租戶／託運單</th>
                  <th>最近失敗原因</th>
                  <th>最近嘗試</th>
                  <th>認領與處理</th>
                </tr>
              </thead>
              <tbody>
                {data.data.map((item) => (
                  <tr key={itemKey(item)}>
                    <td>
                      {item.case_state === 'open' && item.can_retry && (
                        <input
                          type="checkbox"
                          aria-label={`選取 ${item.kind === 'webhook' ? `evt_${item.id}` : item.external_ref ?? item.id}`}
                          checked={selection.some((selected) => itemKey(selected) === itemKey(item))}
                          onChange={(event) => {
                            const checked = event.currentTarget.checked;
                            setSelection((selected) => checked
                              ? [...selected, item]
                              : selected.filter((entry) => itemKey(entry) !== itemKey(item)));
                          }}
                        />
                      )}
                    </td>
                    <td>
                      <Badge tone={item.case_state === 'recovered' ? 'ok' : item.case_state === 'pending' ? 'info' : 'danger'}>{ITEMS[item.kind].title}</Badge>
                      {item.case_id && item.case_state && <div>{STATE[item.case_state]}</div>}
                      {item.is_overdue && <Badge tone="warn">跟進逾時</Badge>}
                      <div className="mono">{item.description}</div>
                      {item.kind === 'callback' && <Link to={`/carrier-callbacks?id=${item.id}`}>回調 #{item.id}</Link>}
                      {item.kind === 'webhook' && <div className="muted mono">evt_{item.id}</div>}
                    </td>
                    <td>
                      <div>{item.tenant_name ?? '—'}</div>
                      {item.shipment_id && (
                        <Link to={`/shipments/${item.shipment_id}`}>{item.external_ref ?? item.shipment_id}</Link>
                      )}
                    </td>
                    <td style={{ overflowWrap: 'anywhere' }}>{item.last_error ?? '未記錄'}</td>
                    <td>
                      <Time value={item.last_attempt_at} />
                      {!item.last_attempt_at && <div className="muted">建立於 <Time value={item.created_at} /></div>}
                      {item.attempt_count !== null && <div className="muted">嘗試 {item.attempt_count} 次</div>}
                    </td>
                    <td>
                      {item.owner_name && <div>{item.owner_name}{item.is_mine && '（我）'}</div>}
                      {item.last_follow_up_at ? (
                        <div className="muted">最後跟進 <Time value={item.last_follow_up_at} /></div>
                      ) : item.attention_since && (
                        <div className="muted">待跟進自 <Time value={item.attention_since} /></div>
                      )}
                      <div className="row">
                      {item.case_state === 'open' && !item.owner_name && (
                        <button className="small" disabled={action.busy} onClick={() => void updateOwnership(item, 'claim')}>認領</button>
                      )}
                      {item.is_mine && (
                        <button className="small" disabled={action.busy} onClick={() => void updateOwnership(item, 'release')}>釋出</button>
                      )}
                      {item.case_id && (
                        <button className="small" disabled={action.busy} onClick={() => setActivity(item)}>處理紀錄</button>
                      )}
                      {item.can_retry && (
                        <button className="small" disabled={action.busy} onClick={() => void retry(item)}>
                          {ITEMS[item.kind].action}
                        </button>
                      )}
                      </div>
                    </td>
                  </tr>
                ))}
                {data.data.length === 0 && (
                  <tr><td colSpan={6} className="muted">此頁沒有符合條件的異常</td></tr>
                )}
              </tbody>
            </table>
          </div>
          {(page > 0 || data.has_more) && (
            <div className="row">
              <button disabled={page === 0 || action.busy} onClick={() => { setSelection([]); setPage(page - 1); }}>上一頁</button>
              <span>第 {page + 1} 頁</span>
              <button disabled={!data.has_more || action.busy} onClick={() => { setSelection([]); setPage(page + 1); }}>下一頁</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
