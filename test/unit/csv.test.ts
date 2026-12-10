import { describe, expect, it } from 'vitest';
import { encodeCsv } from '../../web/src/csv.js';

describe('shipping report CSV encoding', () => {
  it('preserves Unicode, quotes and line breaks, and neutralizes text formulas', () => {
    const csv = encodeCsv([['租戶', '平均秒數'], ['公司,"別名"\n第二行', 90], ['  =1+1', null], ['@租戶', 0]]);
    expect(csv).toBe('\uFEFF"租戶","平均秒數"\r\n"公司,""別名""\n第二行",90\r\n"\'  =1+1",\r\n"\'@租戶",0\r\n');
  });
});
