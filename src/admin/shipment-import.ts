import { parse, CsvError } from 'csv-parse/sync';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseOrThrow } from '../api/v1/routes.js';
import { createShipment, prepareShipmentCreation, type Actor } from '../domain/shipment/shipment.service.js';
import { sha256 } from '../infra/crypto/secrets.js';
import { getTenant } from '../infra/db/repositories.js';
import { badRequest, HttpError, notFound } from '../lib/errors.js';

const MAX_ROWS = 100;
const REQUIRED = ['external_ref', 'recipient_name', 'recipient_phone', 'recipient_address'];
const OPTIONAL = ['recipient_zip', 'weight_g', 'items_summary'];

const file = z.object({
  tenant_id: z.string().uuid(),
  carrier_account_id: z.string().uuid().transform((id) => id.toLowerCase()),
  csv: z.string().min(1).max(128 * 1024),
});
const requestSchema = z.discriminatedUnion('mode', [
  file.extend({ mode: z.literal('preview') }),
  file.extend({ mode: z.literal('import'), rows: z.array(z.number().int().min(1).max(MAX_ROWS)).min(1).max(MAX_ROWS) }),
]);

function parseFile(csv: string) {
  let records: string[][];
  try {
    records = parse(csv, {
      bom: true,
      trim: true,
      skip_empty_lines: true,
      relax_column_count: true,
      to: MAX_ROWS + 2,
      max_record_size: 8192,
    });
  } catch (error) {
    if (!(error instanceof CsvError)) throw error;
    throw badRequest(`CSV 格式錯誤（檔案第 ${error.lines ?? '未知'} 行附近）`);
  }
  const [header, ...rows] = records;
  if (!header || !rows.length) throw badRequest('CSV 必須包含欄名與至少一筆資料');
  if (rows.length > MAX_ROWS) throw badRequest(`每檔最多 ${MAX_ROWS} 筆託運單`);
  if (new Set(header).size !== header.length) throw badRequest('CSV 欄名不能重複');
  const missing = REQUIRED.filter((name) => !header.includes(name));
  const unknown = header.filter((name) => ![...REQUIRED, ...OPTIONAL].includes(name));
  if (missing.length || unknown.length) {
    throw badRequest('CSV 欄名與宅配範本不符', {
      ...(missing.length ? { missing: `缺少欄位 ${missing.join(', ')}` } : {}),
      ...(unknown.length ? { unknown: `有 ${unknown.length} 個未支援的欄位，請使用宅配範本` } : {}),
    });
  }
  const refIndex = header.indexOf('external_ref');
  const refCounts = new Map<string, number>();
  for (const record of rows) {
    const ref = record[refIndex]?.trim();
    if (ref) refCounts.set(ref, (refCounts.get(ref) ?? 0) + 1);
  }
  return rows.map((cells, index) => {
    const values = Object.fromEntries(header.map((name, col) => [name, cells[col]?.trim() ?? '']));
    const ref = values.external_ref!;
    const weight = values.weight_g ?? '';
    const errors: Record<string, string> = {};
    if (cells.length !== header.length) errors.row = '欄數與表頭不一致';
    if (cells.some((cell) => cell.includes('\u0000'))) errors.row = '含有無法匯入的空字元';
    if ((refCounts.get(ref) ?? 0) > 1) errors.external_ref = '本檔案的外部編號重複，請保留一筆後重試';
    if (weight && (!/^\d+$/.test(weight) || Number(weight) > 2147483647)) {
      errors.weight_g = '重量需為 0 至 2147483647 的整數公克';
    }
    return {
      row: index + 1,
      externalRef: ref,
      errors,
      body: {
        service_type: 'HOME_DELIVERY',
        external_ref: ref,
        recipient: {
          name: values.recipient_name,
          phone: values.recipient_phone,
          address: values.recipient_address,
          zip: values.recipient_zip || undefined,
        },
        package: weight ? { weight_g: Number(weight) } : undefined,
        items_summary: values.items_summary || undefined,
      },
    };
  });
}

export function registerShipmentImport(app: FastifyInstance, actorOf: (req: FastifyRequest) => Actor) {
  app.post('/shipments/import', async (req, reply) => {
    const input = parseOrThrow(requestSchema, req.body);
    const tenant = await getTenant(input.tenant_id);
    if (!tenant) throw notFound('tenant');
    const rows = parseFile(input.csv);
    const selected = input.mode === 'import' ? new Set(input.rows) : null;
    if (selected && [...selected].some((row) => row > rows.length)) throw badRequest('匯入列號超出檔案範圍');
    const data = [];
    const actor = actorOf(req);
    for (const line of rows) {
      const summary = { row: line.row, external_ref: line.externalRef };
      if (Object.keys(line.errors).length) {
        data.push({ ...summary, result: 'invalid', errors: line.errors });
        continue;
      }
      if (selected && !selected.has(line.row)) {
        data.push({ ...summary, result: 'not_selected' });
        continue;
      }
      const idempotencyKey = `admin-home-csv:${sha256(line.externalRef)}`;
      const body = { ...line.body, carrier_account_id: input.carrier_account_id };
      try {
        if (input.mode === 'preview') {
          const prepared = await prepareShipmentCreation(tenant.id, idempotencyKey, body);
          data.push(prepared.kind === 'existing'
            ? { ...summary, result: 'existing', shipment_id: prepared.result.shipment.id }
            : { ...summary, result: 'ready' });
        } else {
          const { shipment, replayed } = await createShipment(tenant.id, idempotencyKey, body, actor);
          data.push({ ...summary, result: replayed ? 'existing' : 'created', shipment_id: shipment.id });
        }
      } catch (error) {
        if (error instanceof HttpError && error.statusCode < 500) {
          data.push({
            ...summary,
            result: error.statusCode === 409 ? 'conflict' : 'invalid',
            message: error.statusCode === 409 ? '同一外部編號已用其他內容匯入' : error.message,
            errors: error.statusCode !== 409 ? error.details : undefined,
          });
        } else {
          req.log.error({ tenant_id: tenant.id, row: line.row, error_type: error instanceof Error ? error.name : typeof error },
            'shipment CSV row failed');
          data.push({ ...summary, result: 'error', message: '無法確認結果。請重新預覽後再試' });
        }
      }
    }
    return reply.header('cache-control', 'no-store').send({ data });
  });
}
