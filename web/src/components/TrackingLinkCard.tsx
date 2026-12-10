import { useRef, useState } from 'react';
import { api } from '../api';
import { ErrorBox, Time, useAction, useAsync } from './ui';

interface LinkMetadata {
  active: boolean;
  expires_at: string | null;
}

export function TrackingLinkCard({ shipmentId }: { shipmentId: string }) {
  const path = `/admin/api/shipments/${shipmentId}/tracking-link`;
  const { data, setData, loading, error } = useAsync(() => api<LinkMetadata>(path), [path]);
  const [url, setUrl] = useState<string | null>(null);
  const urlInput = useRef<HTMLInputElement>(null);
  const action = useAction();

  const issue = () => {
    if (data?.active && !confirm('產生新連結後，目前的追蹤連結會失效。確定要繼續？')) return;
    void action.run(async () => {
      const link = await api<{ url: string; expires_at: string }>(path, { method: 'POST', json: {} });
      setData({ active: true, expires_at: link.expires_at });
      setUrl(link.url);
    }, '已產生追蹤連結');
  };

  const revoke = () => {
    if (!confirm('撤銷後，收件人將無法使用目前的追蹤連結。確定要撤銷？')) return;
    void action.run(async () => {
      await api(path, { method: 'DELETE' });
      setData({ active: false, expires_at: null });
      setUrl(null);
    }, '已撤銷追蹤連結');
  };

  return (
    <section className="card stack" aria-label="收件人追蹤連結">
      <div className="row">
        <h2>收件人追蹤連結</h2>
        <span className="spacer" />
        <button disabled={loading || action.busy || Boolean(error)} onClick={issue}>
          {data?.active ? '產生新連結' : '產生連結'}
        </button>
        {data?.active && <button disabled={action.busy} onClick={revoke}>撤銷連結</button>}
      </div>
      <ErrorBox error={error} />
      {action.view}
      {data?.expires_at && (
        <div className="muted">{data.active ? '有效至' : '已到期'} <Time value={data.expires_at} /></div>
      )}
      {url ? (
        <div className="row">
          <input ref={urlInput} aria-label="追蹤連結" className="mono" value={url} readOnly onFocus={(event) => event.target.select()} />
          <button disabled={action.busy} onClick={() => {
            urlInput.current?.select();
            void action.run(async () => {
              try {
                await navigator.clipboard.writeText(url);
              } catch {
                throw new Error('請手動複製已選取的連結');
              }
            }, '已複製連結');
          }}>複製連結</button>
        </div>
      ) : data?.active && (
        <div className="muted">追蹤連結只在產生時顯示，產生新連結會使舊連結失效。</div>
      )}
    </section>
  );
}
