import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

const base = { CREDENTIALS_ENC_KEYS: Buffer.alloc(32, 1).toString('base64') };

describe('PUBLIC_DEMO', () => {
  it('預設關閉：OIDC 照設定、標籤導向 S3、staging 不允許開發登入', () => {
    const c = loadConfig({ ...base, APP_ENV: 'staging', AUTH_DEV_BYPASS: 'true', OIDC_CLIENT_ID: 'a', OIDC_CLIENT_SECRET: 'b' });
    expect(c.publicDemo).toBe(false);
    expect(c.oidcEnabled).toBe(true);
    expect(c.devBypass).toBe(false);
    expect(c.labelDownload).toBe('redirect');
  });

  it('開啟後：免登入、不接 OIDC、啟用 MOCK、標籤由後端轉送', () => {
    const c = loadConfig({ ...base, APP_ENV: 'production', PUBLIC_DEMO: 'true', OIDC_CLIENT_ID: 'a', OIDC_CLIENT_SECRET: 'b' });
    expect(c.publicDemo).toBe(true);
    expect(c.devBypass).toBe(true);
    expect(c.oidcEnabled).toBe(false);
    expect(c.mockCarrierEnabled).toBe(true);
    expect(c.labelDownload).toBe('proxy');
  });

  it('LABEL_DOWNLOAD 可明確指定', () => {
    expect(loadConfig({ ...base, LABEL_DOWNLOAD: 'proxy' }).labelDownload).toBe('proxy');
  });
});
