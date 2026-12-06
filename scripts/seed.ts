/**
 * 本機初始資料：建立一個租戶、API key、MOCK 預設帳號與綠界 C2C 測試帳號。
 * 已有租戶時不重複建立；加 --new-key 可替第一個租戶再發一把 API key。
 */
import { closeDb } from '../src/infra/db/pool.js';
import { seed } from '../src/seed.js';

try {
  await seed({ newKey: process.argv.includes('--new-key') });
} finally {
  await closeDb();
}
