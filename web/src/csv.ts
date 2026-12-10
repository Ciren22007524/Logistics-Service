export function encodeCsv(rows: ReadonlyArray<ReadonlyArray<string | number | null>>): string {
  return '\uFEFF' + rows.map((row) => row.map((value) => {
    if (value === null) return '';
    if (typeof value === 'number') return String(value);
    // 外部欄位可能被試算表當成公式，明確保留為文字。
    const text = /^[=+@-]/.test(value.trimStart()) ? `'${value}` : value;
    return `"${text.replaceAll('"', '""')}"`;
  }).join(',')).join('\r\n') + '\r\n';
}
