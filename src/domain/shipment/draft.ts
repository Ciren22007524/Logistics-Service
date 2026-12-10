import { z } from 'zod';
import { carriers } from '../../carriers/carrier.registry.js';
import { tx } from '../../infra/db/pool.js';
import { audit, getCarrierAccount, lockShipment } from '../../infra/db/repositories.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { assertAccountAllowed, validateShipmentForAccount, type Actor } from './shipment.service.js';
import type { PackageInfo, ShipmentRow } from './types.js';
import { createShipmentSchema } from './validation.js';

const recipientFields = createShipmentSchema.shape.recipient.shape;

export const editDraftSchema = z.object({
  revision: z.number().int().nonnegative(),
  phone: recipientFields.phone.optional(),
  address: recipientFields.address.refine((address) => !address?.includes('\u0000'), { message: '地址含有無法儲存的空字元' }),
  zip: recipientFields.zip.nullable(),
  weight_g: z.number().int().min(0).max(2147483647).nullable().optional(),
}).strict();

export function canEditShipmentDraft(shipment: ShipmentRow): boolean {
  return shipment.status === 'CREATED' && !shipment.submission_started && shipment.attempt_count === 0 &&
    shipment.tracking_number === null && shipment.carrier_shipment_id === null;
}

export async function editShipmentDraft(id: string, patch: z.infer<typeof editDraftSchema>, actor: Actor) {
  return tx(async (client) => {
    const s = await lockShipment(client, id);
    if (!s) throw notFound('shipment');
    if (!canEditShipmentDraft(s)) throw new HttpError(409, 'shipment_draft_locked', '此託運單已進入送單流程，無法再修改');
    if (s.draft_revision !== patch.revision) {
      throw new HttpError(409, 'shipment_draft_changed', '此託運單已更新，請重新整理後再修改');
    }
    if (s.service_type !== 'HOME_DELIVERY' && (patch.address !== undefined || patch.zip !== undefined)) {
      throw new HttpError(422, 'shipment_draft_address_unavailable', '只有宅配託運單可修正地址與郵遞區號');
    }

    const account = await getCarrierAccount(s.carrier_account_id, client);
    if (!account) throw notFound('carrier account');
    assertAccountAllowed(account);
    const adapter = carriers().find(account.carrier_code);
    if (!adapter) throw new HttpError(422, 'carrier_unavailable', '此物流商目前未啟用');

    const { rows: packages } = await client.query<PackageInfo & { id: string }>(
      'SELECT id, weight_g, length_cm, width_cm, height_cm, size_code FROM packages WHERE shipment_id = $1 LIMIT 2',
      [id],
    );
    const originalPackage = packages[0];
    const originalWeight = originalPackage?.weight_g ?? null;
    if (patch.weight_g !== undefined && packages.length > 1) {
      throw new HttpError(409, 'shipment_multiple_packages', '此託運單有多個包裹，無法在此修正重量');
    }

    const recipient = { ...s.recipient };
    if (patch.phone !== undefined) recipient.phone = patch.phone;
    if (patch.address !== undefined && patch.address !== recipient.address) {
      recipient.address = patch.address;
      delete recipient.zip;
    }
    if (patch.zip === null) delete recipient.zip;
    else if (patch.zip !== undefined) recipient.zip = patch.zip;

    const weight = patch.weight_g === undefined ? originalWeight : patch.weight_g;
    const packageInfo = originalPackage || weight !== null ? {
      weight_g: weight,
      length_cm: originalPackage?.length_cm,
      width_cm: originalPackage?.width_cm,
      height_cm: originalPackage?.height_cm,
      size_code: originalPackage?.size_code,
    } : null;
    const { recipient: normalized } = validateShipmentForAccount({
      external_ref: s.external_ref,
      service_type: s.service_type,
      temperature: s.temperature,
      recipient,
      cvs_store: s.cvs_store,
      package: packageInfo,
      cod_amount: s.cod_amount,
      declared_value: s.declared_value,
      items_summary: s.items_summary ?? '',
      preferred_time_slot: s.preferred_time_slot,
      scheduled_pickup_at: s.scheduled_pickup_at?.toISOString() ?? null,
      metadata: s.metadata,
    }, account, adapter);

    const fields = (['phone', 'address', 'zip'] as const)
      .filter((field) => normalized[field] !== s.recipient[field]).map((field) => `recipient.${field}`);
    const weightChanged = weight !== originalWeight;
    if (weightChanged) fields.push('package.weight_g');
    if (fields.length === 0) return { shipment: s, weight_g: weight };

    if (weightChanged) {
      if (originalPackage) await client.query('UPDATE packages SET weight_g = $2 WHERE id = $1', [originalPackage.id, weight]);
      else await client.query('INSERT INTO packages (shipment_id, weight_g) VALUES ($1, $2)', [id, weight]);
    }
    const { rows: [updated] } = await client.query<ShipmentRow>(
      `UPDATE shipments SET recipient = $2, draft_revision = draft_revision + 1, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [id, JSON.stringify(normalized)],
    );
    await audit(client, {
      tenant_id: s.tenant_id, actor: actor.id, action: 'shipment.draft_edited', target_id: id, detail: { fields },
    });
    return { shipment: updated!, weight_g: weight };
  });
}
