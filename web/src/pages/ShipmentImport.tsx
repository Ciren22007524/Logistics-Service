import { useState, type ChangeEvent, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, qs } from '../api';
import { Badge, ErrorBox, useAction, useAsync } from '../components/ui';
import { encodeCsv } from '../csv';

interface Tenant { id: string; name: string }
interface Account { id: string; name: string; carrier_code: string; intake_paused_at: string | null }
interface Carrier { code: string; capabilities: { homeDelivery: boolean } }

const STATUS = {
  ready: '可匯入',
  created: '已建單',
  existing: '已匯入',
  conflict: '與已匯入資料不符',
  blocked: '暫停接單',
  invalid: '資料有誤',
  error: '待確認',
  not_selected: '未選取',
};

interface Row {
  row: number;
  external_ref: string;
  result: keyof typeof STATUS;
  shipment_id?: string;
  message?: string;
  errors?: Record<string, string>;
  correction?: { original_row: number; fields: string[]; extra_fields: string };
}

interface ImportResponse {
  columns: string[];
  data: Row[];
}

const TEMPLATE = encodeCsv([
  ['external_ref', 'recipient_name', 'recipient_phone', 'recipient_address', 'recipient_zip', 'weight_g', 'items_summary'],
  ['ORDER-001', '王小明', '0912345678', '台北市中正區某某路1號', '100', '1200', '服飾'],
]);

export function ShipmentImportPage() {
  const [tenantId, setTenantId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [csv, setCsv] = useState('');
  const [columns, setColumns] = useState<string[]>([]);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const action = useAction();

  const tenants = useAsync(() => api<{ data: Tenant[] }>('/admin/api/tenants'), []);
  const carriers = useAsync(() => api<{ data: Carrier[] }>('/admin/api/carriers'), []);
  const accounts = useAsync(async () => {
    if (!tenantId) return { tenantId, data: [] };
    const response = await api<{ data: Account[] }>(`/admin/api/carrier-accounts${qs({ tenant_id: tenantId })}`);
    return { ...response, tenantId };
  }, [tenantId]);

  const homeCarriers = new Set(carriers.data?.data.filter((carrier) => carrier.capabilities.homeDelivery).map((carrier) => carrier.code));
  const validAccounts = accounts.data?.tenantId === tenantId
    ? accounts.data.data.filter((account) => homeCarriers.has(account.carrier_code))
    : [];
  const account = validAccounts.find((candidate) => candidate.id === accountId);
  const busy = action.busy || reading;

  function resetReview() {
    setColumns([]);
    setRows(null);
    setSelected(new Set());
    setSubmitted(false);
    action.setMessage(null);
  }

  async function loadFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    resetReview();
    setCsv('');
    setFileError(null);
    if (!file) return;
    if (file.size > 512 * 1024) {
      setFileError('CSV 超過大小上限（一般 128 KB，待修正檔 512 KB）');
      return;
    }
    setReading(true);
    try {
      const contents = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      if (!contents.trim()) setFileError('CSV 檔案沒有內容');
      else setCsv(contents);
    } catch {
      setFileError('無法讀取檔案，請使用 UTF-8 CSV');
    } finally {
      setReading(false);
    }
  }

  const preview = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!account || account.intake_paused_at) return;
    resetReview();
    void action.run(async () => {
      const result = await api<ImportResponse>('/admin/api/shipments/import', {
        method: 'POST', json: { mode: 'preview', tenant_id: tenantId, carrier_account_id: accountId, csv },
      });
      setColumns(result.columns);
      setRows(result.data);
      setSelected(new Set(result.data.filter((row) => row.result === 'ready').map((row) => row.row)));
    });
  };

  const importSelected = () => action.run(async () => {
    const result = await api<ImportResponse>('/admin/api/shipments/import', {
      method: 'POST', json: { mode: 'import', tenant_id: tenantId, carrier_account_id: accountId, csv, rows: [...selected] },
    });
    setColumns(result.columns);
    const previous = new Map(rows?.map((row) => [row.row, row]));
    setRows(result.data.map((row) => {
      const original = previous.get(row.row);
      return row.result === 'not_selected' && original?.result !== 'ready' ? original ?? row : row;
    }));
    setSubmitted(true);
    setSelected(new Set());
  });

  const corrections = rows?.flatMap((row) => {
    if (!row.correction) return [];
    const notes = [row.message, ...Object.entries(row.errors ?? {}).map(([field, message]) => `${field}：${message}`)];
    return [[
      ...row.correction.fields.map((value, index) => {
        const column = columns[index];
        const hasLeadingZero = (column === 'recipient_phone' || column === 'recipient_zip') && /^0\d+$/.test(value.trim());
        return value.startsWith("'") || hasLeadingZero ? `'${value}` : value;
      }),
      row.correction.original_row,
      notes.filter(Boolean).join('；'),
      row.correction.extra_fields,
    ]];
  }) ?? [];

  function downloadCorrections() {
    const content = encodeCsv([[...columns, 'import_row', 'import_error', 'import_extra_fields'], ...corrections]);
    const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'home-delivery-corrections.csv';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>批次匯入託運單</h1>
          <div className="sub">宅配 · 每檔最多 100 筆 · UTF-8 CSV</div>
        </div>
        <a className="btn" download="home-delivery-template.csv" href={`data:text/csv;charset=utf-8,${encodeURIComponent(TEMPLATE)}`}>
          下載宅配範本
        </a>
      </div>
      <form className="card row" onSubmit={preview}>
        <label className="field">
          租戶
          <select required disabled={busy || tenants.loading} value={tenantId} onChange={(event) => {
            setTenantId(event.target.value);
            setAccountId('');
            resetReview();
          }}>
            <option value="">選擇租戶</option>
            {tenants.data?.data.map((tenant) => <option key={tenant.id} value={tenant.id}>{tenant.name}</option>)}
          </select>
        </label>
        <label className="field">
          宅配物流商帳號
          <select required disabled={busy || !tenantId || accounts.loading || carriers.loading} value={accountId} onChange={(event) => {
            setAccountId(event.target.value);
            resetReview();
          }}>
            <option value="">{tenantId && !accounts.loading && !validAccounts.length ? '沒有可用的宅配帳號' : '選擇物流商帳號'}</option>
            {validAccounts.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}（{option.carrier_code}{option.intake_paused_at ? '・暫停接單' : ''}）
              </option>
            ))}
          </select>
          {account?.intake_paused_at && <span className="muted">此帳號已暫停接單，請選擇其他帳號。</span>}
        </label>
        <label className="field">
          CSV 檔案
          <input type="file" accept=".csv,text/csv" disabled={busy} onChange={(event) => void loadFile(event)} />
        </label>
        <button type="submit" disabled={busy || !csv || !tenantId || !account || Boolean(account.intake_paused_at)}>
          預覽匯入
        </button>
      </form>
      <ErrorBox error={fileError ?? tenants.error ?? carriers.error ?? accounts.error} />
      <div aria-live="polite">{action.view}{busy && <div className="muted">處理中…</div>}</div>
      {rows && (
        <>
          <div className="row" aria-live="polite">
            {submitted ? (
              <span>已建單 {rows.filter((row) => row.result === 'created').length} 筆</span>
            ) : (
              <>
                <span>選取 {selected.size} 筆，共 {rows.length} 筆資料</span>
                <button className="primary" disabled={busy || selected.size === 0 || !account || Boolean(account.intake_paused_at)} onClick={() => void importSelected()}>
                  確認匯入 {selected.size} 筆
                </button>
              </>
            )}
            {corrections.length > 0 && (
              <button disabled={busy} onClick={downloadCorrections}>下載待修正 CSV（{corrections.length} 筆）</button>
            )}
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>選取</th><th>資料筆次</th><th>外部編號</th><th>結果</th><th>說明</th></tr></thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.row}>
                    <td>
                      {row.result === 'ready' && !submitted && (
                        <input type="checkbox" aria-label={`選取第 ${row.row} 筆`} checked={selected.has(row.row)} disabled={busy}
                          onChange={(event) => {
                            const checked = event.currentTarget.checked;
                            setSelected((current) => {
                              const next = new Set(current);
                              if (checked) next.add(row.row);
                              else next.delete(row.row);
                              return next;
                            });
                          }} />
                      )}
                    </td>
                    <td>{row.row}</td>
                    <td>{row.shipment_id ? <Link to={`/shipments/${row.shipment_id}`}>{row.external_ref}</Link> : row.external_ref || '—'}</td>
                    <td><Badge tone={row.result === 'ready' || row.result === 'created' ? 'ok' : ''}>{STATUS[row.result]}</Badge></td>
                    <td>
                      {row.message && <div>{row.message}</div>}
                      {Object.entries(row.errors ?? {}).map(([field, message]) => <div key={field}>{field}：{message}</div>)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
