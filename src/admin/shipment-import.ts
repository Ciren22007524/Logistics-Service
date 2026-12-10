import { parse, CsvError } from 'csv-parse/sync';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { parseOrThrow } from '../api/v1/routes.js';
import { createShipment, prepareShipmentCreation, type Actor } from '../domain/shipment/shipment.service.js';
import { sha256 } from '../infra/crypto/secrets.js';
import { getTenant } from '../infra/db/repositories.js';
import { badRequest, HttpError, notFound } from '../lib/errors.js';

const MAX_ROWS = 100;
const MAX_UPLOAD_BYTES = 128 * 1024;
const MAX_CORRECTION_BYTES = 512 * 1024;
const CORRECTION_COLUMNS = ['import_row', 'import_error', 'import_extra_fields'];
const REQUIRED = ['external_ref', 'recipient_name', 'recipient_phone', 'recipient_address'];
const OPTIONAL = ['recipient_zip', 'weight_g', 'items_summary'];

const file = z.object({
  tenant_id: z.string().uuid(),
  carrier_account_id: z.string().uuid().transform((id) => id.toLowerCase()),
  csv: z.string().min(1).max(MAX_CORRECTION_BYTES),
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
      max_record_size: 64 * 1024,
    });
  } catch (error) {
    if (!(error instanceof CsvError)) throw error;
    throw badRequest(`CSV 格式錯誤（檔案第 ${error.lines ?? '未知'} 行附近）`);
  }
  const [header, ...rows] = records;
  if (!header || !rows.length) throw badRequest('CSV 必須包含欄名與至少一筆資料');
  if (rows.length > MAX_ROWS) throw badRequest(`每檔最多 ${MAX_ROWS} 筆託運單`);
  if (new Set(header).size !== header.length) throw badRequest('CSV 欄名不能重複');
  const isCorrection = CORRECTION_COLUMNS.every((name) => header.includes(name));
  const uploadLimit = isCorrection ? MAX_CORRECTION_BYTES : MAX_UPLOAD_BYTES;
  if (Buffer.byteLength(csv, 'utf8') > uploadLimit) throw badRequest(`CSV 檔案大小上限為 ${uploadLimit / 1024} KB`);
  const supported = [...REQUIRED, ...OPTIONAL, ...(isCorrection ? CORRECTION_COLUMNS : [])];
  const missing = REQUIRED.filter((name) => !header.includes(name));
  const unknown = header.filter((name) => !supported.includes(name));
  if (missing.length || unknown.length) {
    throw badRequest('CSV 欄名與宅配範本不符', {
      ...(missing.length ? { missing: `缺少欄位 ${missing.join(', ')}` } : {}),
      ...(unknown.length ? { unknown: `有 ${unknown.length} 個未支援的欄位，請使用宅配範本` } : {}),
    });
  }
  const columns = header.filter((name) => !CORRECTION_COLUMNS.includes(name));
  const fieldIndexes = columns.map((name) => header.indexOf(name));
  const originalRowIndex = header.indexOf('import_row');
  const extraFieldsIndex = header.indexOf('import_extra_fields');
  const decodeField = (value: string, column: string) => {
    // 待修正檔以單引號保護公式、電話及郵遞區號的前導零。原有單引號會多補一個。
    if (!isCorrection || !value.startsWith("'")) return value;
    const unquoted = value.slice(1);
    const hasLeadingZero = (column === 'recipient_phone' || column === 'recipient_zip') && /^0\d+$/.test(unquoted.trim());
    return unquoted.startsWith("'") || /^[=+@-]/.test(unquoted.trimStart()) || hasLeadingZero ? unquoted : value;
  };
  const sourceRows = rows.map((cells, index) => {
    const fields = fieldIndexes.map((col) => decodeField(cells[col] ?? '', header[col]!));
    const requestedRow = Number(cells[originalRowIndex]);
    const originalRow = isCorrection && Number.isSafeInteger(requestedRow) && requestedRow > 0 ? requestedRow : index + 1;
    return {
      cells,
      fields,
      originalRow,
      values: Object.fromEntries(columns.map((name, col) => [name, fields[col]!.trim()])),
      extraFields: cells.length > header.length ? JSON.stringify(cells.slice(header.length)) : (cells[extraFieldsIndex] ?? ''),
    };
  });
  const refCounts = new Map<string, number>();
  for (const { values } of sourceRows) {
    const ref = values.external_ref;
    if (ref) refCounts.set(ref, (refCounts.get(ref) ?? 0) + 1);
  }
  const parsedRows = sourceRows.map(({ cells, fields, originalRow, values, extraFields }, index) => {
    const ref = values.external_ref!;
    const weight = values.weight_g ?? '';
    const errors: Record<string, string> = {};
    if (cells.length !== header.length) errors.row = '欄數與表頭不一致';
    if (isCorrection && extraFields.trim()) errors.import_extra_fields = '請將多出的資料移至正確欄位，再清空此欄';
    if (fields.some((cell) => cell.includes('\u0000'))) errors.row = '含有無法匯入的空字元';
    if ((refCounts.get(ref) ?? 0) > 1) errors.external_ref = '本檔案的外部編號重複，請保留一筆後重試';
    if (weight && (!/^\d+$/.test(weight) || Number(weight) > 2147483647)) {
      errors.weight_g = '重量需為 0 至 2147483647 的整數公克';
    }
    return {
      row: index + 1,
      externalRef: ref,
      correction: { original_row: originalRow, fields, extra_fields: extraFields },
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
  return { columns, rows: parsedRows };
}

export function registerShipmentImport(app: FastifyInstance, actorOf: (req: FastifyRequest) => Actor) {
  app.post('/shipments/import', async (req, reply) => {
    const input = parseOrThrow(requestSchema, req.body);
    const tenant = await getTenant(input.tenant_id);
    if (!tenant) throw notFound('tenant');
    const { columns, rows } = parseFile(input.csv);
    const selected = input.mode === 'import' ? new Set(input.rows) : null;
    if (selected && [...selected].some((row) => row > rows.length)) throw badRequest('匯入列號超出檔案範圍');
    const data = [];
    const actor = actorOf(req);
    for (const line of rows) {
      const summary = { row: line.row, external_ref: line.externalRef };
      if (Object.keys(line.errors).length) {
        data.push({ ...summary, result: 'invalid', errors: line.errors, correction: line.correction });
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
        if (error instanceof HttpError && error.code === 'carrier_account_intake_paused') {
          data.push({ ...summary, result: 'blocked', message: error.message });
        } else if (error instanceof HttpError && error.statusCode < 500) {
          data.push({
            ...summary,
            result: error.statusCode === 409 ? 'conflict' : 'invalid',
            message: error.statusCode === 409 ? '同一外部編號已用其他內容匯入' : error.message,
            errors: error.statusCode !== 409 ? error.details : undefined,
            correction: line.correction,
          });
        } else {
          req.log.error({ tenant_id: tenant.id, row: line.row, error_type: error instanceof Error ? error.name : typeof error },
            'shipment CSV row failed');
          data.push({ ...summary, result: 'error', message: '無法確認結果。請重新預覽後再試' });
        }
      }
    }
    return reply.header('cache-control', 'no-store').send({ columns, data });
  });
}
