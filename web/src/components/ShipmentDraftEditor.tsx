import { useState, type FormEvent } from 'react';
import { api, type Shipment } from '../api';
import { useAction } from './ui';

interface Props {
  shipment: Shipment;
  revision: number;
  weight: number | null;
  onSaved: () => void;
}

export function ShipmentDraftEditor({ shipment, revision, weight, onSaved }: Props) {
  const [open, setOpen] = useState(false);
  const oldAddress = shipment.recipient.address ?? '';
  const oldZip = shipment.recipient.zip ?? '';
  const oldWeight = weight === null ? '' : String(weight);
  const [phone, setPhone] = useState(shipment.recipient.phone);
  const [address, setAddress] = useState(oldAddress);
  const [zip, setZip] = useState(oldZip);
  const [weightInput, setWeightInput] = useState(oldWeight);
  const action = useAction();

  const changeAddress = (value: string) => {
    setAddress(value);
    if (zip === oldZip) setZip('');
  };

  const changed = phone !== shipment.recipient.phone || address !== oldAddress || zip !== oldZip || weightInput !== oldWeight;
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const body = {
      revision,
      ...(phone !== shipment.recipient.phone ? { phone } : {}),
      ...(shipment.service_type === 'HOME_DELIVERY' && address !== oldAddress ? { address } : {}),
      ...(shipment.service_type === 'HOME_DELIVERY' && zip !== oldZip ? { zip: zip.trim() || null } : {}),
      ...(weightInput !== oldWeight ? { weight_g: weightInput === '' ? null : Number(weightInput) } : {}),
    };
    if (await action.run(
      () => api(`/admin/api/shipments/${shipment.id}/draft`, { method: 'PATCH', json: body }),
    )) {
      setOpen(false);
      onSaved();
    }
  };

  const cancel = () => {
    setOpen(false);
    setPhone(shipment.recipient.phone);
    setAddress(oldAddress);
    setZip(oldZip);
    setWeightInput(oldWeight);
    action.setMessage(null);
  };

  if (!open) {
    return (
      <section className="card row" aria-label="送單前修正">
        <button onClick={() => setOpen(true)}>修正託運資料</button>
      </section>
    );
  }

  return (
    <form className="card stack" onSubmit={(event) => void save(event)}>
      <h2>修正託運資料</h2>
      <div className="form-grid">
        <label className="field">收件人電話
          <input type="tel" value={phone} onChange={(event) => setPhone(event.target.value)} required maxLength={20} disabled={action.busy} />
        </label>
        <label className="field">包裹重量（公克）
          <input type="number" min="0" max="2147483647" step="1" value={weightInput} disabled={action.busy}
            onChange={(event) => setWeightInput(event.target.value)} />
        </label>
        {shipment.service_type === 'HOME_DELIVERY' && <>
          <label className="field">收件地址
            <input value={address} onChange={(event) => changeAddress(event.target.value)} required maxLength={200} disabled={action.busy} />
          </label>
          <label className="field">郵遞區號
            <input inputMode="numeric" value={zip} onChange={(event) => setZip(event.target.value)} maxLength={6} disabled={action.busy} />
          </label>
        </>}
      </div>
      <div aria-live="polite">{action.view}</div>
      <div className="row">
        <button className="primary" disabled={action.busy || !changed}>儲存託運資料</button>
        <button type="button" onClick={cancel} disabled={action.busy}>取消修改</button>
      </div>
    </form>
  );
}
