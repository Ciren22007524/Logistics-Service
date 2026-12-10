import { useState, type FormEvent } from 'react';
import { api, qs } from '../api';
import { encodeCsv } from '../csv';
import { ErrorBox, Loading, useAsync } from '../components/ui';

interface ShipmentMetrics {
  tenant_id: string;
  tenant_name: string;
  carrier_code: string;
  shipments: number;
  submit_avg_seconds: number | null;
  submit_complete: number;
  submit_late: number;
  submit_missing: number;
  submit_open_late: number;
  delivery_avg_seconds: number | null;
  delivery_complete: number;
  delivery_late: number;
  delivery_missing: number;
  delivery_open_late: number;
}

const dateInTaipei = (daysAgo: number) =>
  new Date(Date.now() + (8 - daysAgo * 24) * 3600_000).toISOString().slice(0, 10);

const hours = (seconds: number | null) =>
  seconds === null ? '—' : `${(seconds / 3600).toLocaleString('zh-TW', { maximumFractionDigits: 2 })} 小時`;

export function ShippingPerformancePage() {
  const [query, setQuery] = useState(() => ({
    from: dateInTaipei(29),
    to: dateInTaipei(0),
    tenant_id: '',
    carrier_code: '',
    submit_hours: '24',
    delivery_hours: '72',
  }));
  const { data, loading, error, reload } = useAsync(async () => {
    const report = await api<{ data: ShipmentMetrics[] }>(`/admin/api/reports/shipping-performance${qs(query)}`);
    return { ...report, query };
  }, [query]);
  const results = data?.query === query ? data.data : null;
  const tenants = useAsync(() => api<{ data: { id: string; name: string }[] }>('/admin/api/tenants'), []);
  const carriers = useAsync(() => api<{ data: { code: string; name: string }[] }>('/admin/api/carriers'), []);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const next = {
      from: String(fields.get('from')),
      to: String(fields.get('to')),
      tenant_id: String(fields.get('tenant_id')),
      carrier_code: String(fields.get('carrier_code')),
      submit_hours: String(fields.get('submit_hours')),
      delivery_hours: String(fields.get('delivery_hours')),
    };
    if (JSON.stringify(next) === JSON.stringify(query)) reload();
    else setQuery(next);
  };

  const download = () => {
    if (!results?.length) return;
    const csv = encodeCsv([
      ['開始日期（台北）', '結束日期（台北）', '租戶 ID', '租戶', '物流商', '託運單數', '取號門檻（小時）',
        '建單至取號平均秒數', '已取號樣本數', '已取號超時數', '待取號已超時數', '取號時點不完整數',
        '送達門檻（小時）', '交寄至送達平均秒數', '已送達樣本數', '已送達超時數', '待送達已超時數', '配送時點不完整數'],
      ...results.map((row) => [
        query.from, query.to, row.tenant_id, row.tenant_name, row.carrier_code, row.shipments, Number(query.submit_hours),
        row.submit_avg_seconds, row.submit_complete, row.submit_late, row.submit_open_late, row.submit_missing,
        Number(query.delivery_hours), row.delivery_avg_seconds, row.delivery_complete, row.delivery_late, row.delivery_open_late, row.delivery_missing,
      ]),
    ]);
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `shipping-performance-${query.from}-${query.to}.csv`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1>配送時效</h1>
          <div className="sub">依託運單建立日期統計（台北時間，最多 90 天）</div>
        </div>
        <button disabled={loading || Boolean(error) || !results?.length} onClick={download}>匯出 CSV</button>
      </div>
      <form className="card row" onSubmit={submit}>
        <label className="field">開始日期<input name="from" type="date" defaultValue={query.from} required /></label>
        <label className="field">結束日期<input name="to" type="date" defaultValue={query.to} required /></label>
        <label className="field">
          租戶
          <select name="tenant_id" defaultValue="">
            <option value="">全部租戶</option>
            {tenants.data?.data.map((tenant) => <option key={tenant.id} value={tenant.id}>{tenant.name}</option>)}
          </select>
        </label>
        <label className="field">
          物流商
          <select name="carrier_code" defaultValue="">
            <option value="">全部物流商</option>
            {carriers.data?.data.map((carrier) => <option key={carrier.code} value={carrier.code}>{carrier.name}</option>)}
          </select>
        </label>
        <label className="field">取號門檻（小時）<input name="submit_hours" type="number" min="1" max="720" defaultValue={query.submit_hours} required /></label>
        <label className="field">送達門檻（小時）<input name="delivery_hours" type="number" min="1" max="2160" defaultValue={query.delivery_hours} required /></label>
        <button disabled={loading}>查詢</button>
      </form>
      <ErrorBox error={error ?? tenants.error ?? carriers.error} />
      {loading ? <Loading /> : !error && results && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>租戶／物流商</th><th>託運單數</th><th>建單至取號</th><th>交寄至送達</th></tr></thead>
            <tbody>
              {results.map((row) => (
                <tr key={`${row.tenant_id}:${row.carrier_code}`}>
                  <td>{row.tenant_name}<div className="muted">{row.carrier_code}</div></td>
                  <td>{row.shipments}</td>
                  <td>
                    <div>平均 {hours(row.submit_avg_seconds)}（{row.submit_complete} 筆）</div>
                    <div>超時 {row.submit_late} 筆 · 待取號已超時 {row.submit_open_late} 筆</div>
                    <div className="muted">時間點不完整 {row.submit_missing} 筆</div>
                  </td>
                  <td>
                    <div>平均 {hours(row.delivery_avg_seconds)}（{row.delivery_complete} 筆）</div>
                    <div>超時 {row.delivery_late} 筆 · 待送達已超時 {row.delivery_open_late} 筆</div>
                    <div className="muted">時間點不完整 {row.delivery_missing} 筆</div>
                  </td>
                </tr>
              ))}
              {results.length === 0 && <tr><td colSpan={4}>日期範圍內沒有符合條件的託運單</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
