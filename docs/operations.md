# 物流平台操作手冊

出事時照這份處理。每個告警都有對應章節，告警訊息裡的 `runbook` 就是這裡的錨點（例如 `docs/operations.md#outbox_backlog`）。

> 原則：**先止血、再查原因、最後補資料**。所有批次指令預設只預覽，加 `--yes` 才會動資料；動手前先跑一次預覽，確認筆數合理。

## 1. 先看哪裡

| 要看什麼 | 去哪裡 |
| --- | --- |
| 服務活著嗎 | `GET /healthz` → `{"ok":true,"checks":{"db":"ok","redis":"ok"}}`；非 200 = 資料庫或 Redis 有問題 |
| 指標 | `GET /metrics`（`Authorization: Bearer $METRICS_TOKEN`）；有架 Prometheus 就看 `http://localhost:29090` 的 Alerts 頁 |
| 告警紀錄 | log 裡 `"alert":true` 的行，`alert_kind` 是告警代碼；有設 `ALERT_WEBHOOK_URL` 的話也會推播 |
| 單筆託運單 | 後台 `/shipments/{id}`：軌跡、webhook 事件、回調原文、操作紀錄、最近錯誤 |
| 失敗單 | 後台 `/shipments?status=FAILED`；異常單 `?status=EXCEPTION` |
| webhook 投遞 | 後台 `/outbox`（可篩 PENDING／DEAD，單筆重送） |
| 物流商回調 | 後台 `/carrier-callbacks`（勾「只看錯誤」） |

告警有兩個來源，門檻相同：

- **內建檢查**：Worker 每 5 分鐘（`HEALTH_CHECK_CRON`）比對門檻，同一種告警 30 分鐘內只發一次（`ALERT_COOLDOWN_MINUTES`）。不用架任何東西。
- **Prometheus**：`docker compose --profile monitoring up -d`，規則在 `ops/prometheus/alerts.yml`（改規則後跑 `promtool test rules ops/prometheus/alerts.test.yml`）。

另外有三種「單筆事件」告警，沒有冷卻時間，每發生一次就發一次：

| 代碼 | 什麼時候 | 處理 |
| --- | --- | --- |
| `submit_failed` | 一筆託運單建單最終失敗（認證錯誤、未知錯誤、或暫時性錯誤重試用盡） | 少量：看該單 `last_error`；大量同時出現 → [submit_failure_ratio](#submit_failure_ratio) |
| `webhook_dead` | 一筆 webhook 重試用盡 | → [outbox_dead](#outbox_dead) |
| `<佇列名>_failed` | 背景任務重試用盡（例如 `fetch-label_failed`、`process-callback_failed`） | 看告警 `data` 裡的 shipmentId／callbackId，到後台查該筆 |

每日 09:05（台北）還有 `stale_shipments`（卡單摘要），見 [stale_shipments](#stale_shipments)。

## 2. 告警一覽

| 代碼 | 門檻（預設） | 代表什麼 | 嚴重度 |
| --- | --- | --- | --- |
| [submit_failure_ratio](#submit_failure_ratio) | 最近 1 小時失敗率 ≥ 20% 且樣本 ≥ 10 | 物流商 API 有問題，或帳號金鑰失效 | 高 |
| [outbox_backlog](#outbox_backlog) | 到期未送 ≥ 100 筆，或最舊等待 ≥ 300 秒 | dispatcher 沒在跑，或上游很慢 | 高 |
| [outbox_dead](#outbox_dead) | DEAD > 0 | 上游 24 小時以上收不到 webhook | 中 |
| [callback_backlog](#callback_backlog) | 最舊未處理回調 ≥ 600 秒 | Worker 沒在跑，或回調對不到託運單 | 高 |
| [callback_latency](#callback_latency) | 最近 15 分鐘 p95 ≥ 120 秒 | Worker 忙不過來 | 中 |
| [callback_rejected](#callback_rejected) | 最近 1 小時驗簽失敗 ≥ 20 筆 | 物流商金鑰不一致，或有人亂打回調網址 | 中 |
| [queue_backlog](#queue_backlog) | 任一佇列 waiting＋delayed ≥ 500 | Worker 不夠或卡住 | 中 |
| [stuck_created](#stuck_created) | 卡在 CREATED 超過 10 分鐘 ≥ 10 筆 | 建單任務沒被執行 | 中 |
| [infra_down](#infra_down) | `/healthz` 非 200、業務指標抓不到、`/metrics` 連不到 | 資料庫、Redis 或服務本身掛了 | 高 |

門檻都能用 `.env` 的 `ALERT_*` 調整（見 `.env.example`）。改了內建門檻，記得同步 `ops/prometheus/alerts.yml`。

## 3. 各告警處理步驟

<a id="submit_failure_ratio"></a>

### submit_failure_ratio：建單失敗率過高

建單流程：送物流商失敗時，暫時性錯誤（逾時、5xx、限流）會自動重試，間隔 30 秒、1、2、4、8 分鐘，第 6 次仍失敗才變 FAILED（約 15 分鐘）；驗證錯誤（地址、電話格式）與認證錯誤不重試，直接 FAILED。

1. **看錯誤類型**：後台 `/shipments?status=FAILED`，或：

   ```sql
   SELECT carrier_code, split_part(last_error, ']', 1) AS kind, count(*)
   FROM shipments WHERE status = 'FAILED' AND updated_at > now() - interval '1 hour'
   GROUP BY 1, 2 ORDER BY 3 DESC;
   ```

   有 Prometheus 的話看 `logistics_carrier_requests_total`，依 `carrier`、`outcome` 分組。
2. **依類型處理**
   - `[RETRYABLE]` 很多 → 物流商 API 不穩或掛了。查物流商狀態頁、聯絡物流商。系統會自己重試，**不用急著手動重送**。
   - `[AUTH]` → 金鑰錯或過期（綠界：HashKey、HashIV、MerchantID）。到後台 `/carrier-accounts` 確認帳號，向物流商確認金鑰，改好後再重送。
   - `[VALIDATION]` 很多 → 通常是上游送的資料格式變了（電話、地址、品名）。看 `last_error` 的欄位，通知上游修正；這類單要上游修資料後重新建單，不要重送。
   - `[UNKNOWN]` → 看應用程式 log（搜尋該 shipment id），多半是物流商回了沒見過的格式。
3. **物流商恢復後批次重送**（只限 RETRYABLE、AUTH、UNKNOWN，不要重送 VALIDATION）：

   ```bash
   npm run ops:retry-failed -- --carrier ECPAY_CVS --hours 3 --error RETRYABLE
   ```

   確認清單無誤後加 `--yes`。重送是冪等的：綠界以 MerchantTradeNo 擋重複建單。
4. 量太大、或要讓上游先知道：上游會收到 `shipment.failed` webhook；需要時通知上游暫停出貨或改用其他物流商帳號。

<a id="outbox_backlog"></a>

### outbox_backlog：webhook 堆積

「到期未送」指 `next_retry_at` 已到卻沒送出。排程中的重試（還沒到時間）不算堆積。

1. 確認 dispatcher 在跑：Worker 程序活著嗎？（API 內建 Worker 時看 API；`RUN_WORKER=false` 時看獨立 Worker。）log 裡有沒有 `outbox dispatch loop error`。
2. 確認資料庫正常（`/healthz`）。dispatcher 用 `FOR UPDATE SKIP LOCKED`，可以多開 Worker 分擔。
3. 上游回應很慢也會堆積：每筆最多等 `WEBHOOK_TIMEOUT_MS`（預設 10 秒）。看後台 `/outbox` 的 `last_error` 是否都是 `timeout`，是的話通知上游。
4. 恢復後不用手動處理，dispatcher 會依序送完。

<a id="outbox_dead"></a>

### outbox_dead：webhook 重試用盡

重試間隔 1 分、5 分、30 分、2 小時、6 小時、24 小時，全部失敗才變 DEAD，代表上游大約 33 小時都收不到。

1. 看是哪個租戶、什麼錯誤：後台 `/outbox?status=DEAD`；`last_error` 是 `HTTP 5xx`／`timeout`／連線錯誤 → 上游的問題；`HTTP 401／403` → 上游驗簽失敗，確認對方用的 webhook secret 是否最新（後台輪替過 secret 嗎？）。
2. 通知該租戶的上游負責人。
3. 上游恢復後批次重送：

   ```bash
   npm run ops:redeliver-dead -- --tenant <租戶 ID>
   ```

   確認後加 `--yes`。單筆可在後台 `/outbox` 按「重送」。上游必須以事件 id（`evt_…`）做冪等，重送不會造成重複處理。
4. DEAD 沒清掉之前，這個告警每 30 分鐘會再提醒一次。

<a id="callback_backlog"></a>

### callback_backlog：物流商回調未處理

回調收到後先存原文、驗簽，再排入 `process-callback` 佇列。

1. Worker 有在跑嗎？佇列有沒有積壓（`logistics_queue_jobs{queue="process-callback"}`）？
2. 後台 `/carrier-callbacks` 看未處理的那幾筆：錯誤是 `shipment not found (will retry)` → 回調比建單結果先到，或物流商單號對不到。這類會自動重試 8 次（指數退避），用盡會發 `process-callback_failed`。
3. 對不到託運單又確定不是我們的單（例如物流商後台手動建的），可以不理；若是我們的單，查 `carrier_payload` 裡的物流商單號是否有存下來。
4. 漏處理的狀態不會永遠遺失：`poll-scan`（每小時 :17）會主動向物流商查詢 2 小時沒更新的單。

<a id="callback_latency"></a>

### callback_latency：回調處理太慢

1. 看 `logistics_queue_jobs` 哪個佇列積壓；`process-callback` 一個 Worker 預設併發 10。
2. 看資料庫是否很慢（每筆回調會鎖該託運單、寫軌跡與 outbox）。
3. 需要時多開 Worker（`npm run start:worker`，任務可重入，多開不會重複處理）。

<a id="callback_rejected"></a>

### callback_rejected：回調驗簽失敗

1. 後台 `/carrier-callbacks` 勾「只看錯誤」，看錯誤原因與來源 IP（headers 的 `x-forwarded-for`）。
2. `signature verification failed` 全部來自同一家物流商 → 那家的金鑰跟我們存的不一致（對方換了金鑰？我們設錯帳號？）。比對後台 `/carrier-accounts`。
3. 來源不明、內容亂七八糟 → 有人在掃描回調網址。驗簽失敗的回調不會改任何資料，可以觀察；量大的話在反向代理或 WAF 擋來源。
4. 驗簽失敗時，綠界會收到 `0|ERROR` 並重送，金鑰修正後通常會自己補上。

<a id="queue_backlog"></a>

### queue_backlog：佇列積壓

1. 是哪個佇列？
   - `submit-shipment` 的 delayed 很多 → 物流商在出錯、大量單在等重試，先看 [submit_failure_ratio](#submit_failure_ratio)。
   - waiting 很多 → Worker 不夠或卡住。
2. Worker 活著嗎？log 有沒有持續出現 `job failed`？
3. Redis 記憶體夠嗎？BullMQ 需要 `maxmemory-policy noeviction`（compose 已設定）。
4. 多開 Worker 分擔。

<a id="stuck_created"></a>

### stuck_created：託運單卡在 CREATED

建單 API 回 202 後，會排 `submit-shipment` 任務；`poll-scan` 每小時也會把卡住的單重新排入。

1. Worker 有在跑嗎？
2. Redis 正常嗎？排程失敗時，建單 API 的 log 會有 `enqueue submit failed`。
3. 恢復後等下一輪 `poll-scan`（每小時 :17），或重啟 Worker。

<a id="infra_down"></a>

### infra_down：資料庫、Redis 或服務掛了

| 狀況 | 影響 | 處理 |
| --- | --- | --- |
| PostgreSQL 掛 | 全部 API 失敗、`/healthz` 503 | 恢復資料庫；服務不用重啟（連線池會重連） |
| Redis 掛 | 後台無法登入（session）、背景任務停擺、建單可以寫入但不會送出 | 恢復 Redis；之後 `poll-scan` 會補送卡住的單 |
| S3／MinIO 掛 | 標籤存不進去、下載標籤失敗，其他正常 | 恢復後 `fetch-label` 自動重試 5 次；用盡的單在後台按「重新取標籤」 |
| auth-service 掛 | 後台登入不了；已登入的人換新 token 時會收到 503 | 等 auth-service 恢復；上游 API（API key）、物流商回調、背景任務都不受影響 |
| 服務本身掛 | 全部停擺 | 看程序 log 的最後錯誤；`npm start` 重啟。物流商回調期間會失敗，綠界會重送，其他靠 `poll-scan` 補 |

<a id="stale_shipments"></a>

### stale_shipments：每日卡單摘要

每天 09:05 檢查，各狀態停留超過下列時間就告警：CREATED 1 小時、LABEL_PENDING 1 天、READY_TO_SHIP 3 天（`STALE_READY_TO_SHIP_DAYS`）、EXCEPTION 1 天、IN_TRANSIT 5 天。

- READY_TO_SHIP 太久 → 倉庫還沒出貨，通知出貨單位；或標籤印了但物流商沒收件。
- LABEL_PENDING 太久 → 標籤抓不到，在後台按「重新取標籤」；綠界要確認單號在綠界後台存在。
- EXCEPTION → 看軌跡的異常原因（地址錯、拒收），聯絡收件人或上游。
- IN_TRANSIT 太久 → 向物流商查件。

## 4. 例行操作

### 物流商金鑰輪替

1. `npm run gen:key` 產生新金鑰。
2. `.env` 的 `CREDENTIALS_ENC_KEYS` 改成「新金鑰,舊金鑰」（新的放第一把），重啟服務。
3. `npm run credentials:rotate`：把所有物流商帳號用新金鑰重新加密。
4. 確認無誤後，把舊金鑰從 `CREDENTIALS_ENC_KEYS` 移除，再重啟。

### 從沙箱切換到正式帳號

開發與測試環境禁止使用正式帳號（`is_sandbox=false`），只有 `APP_ENV=production` 能用。

1. 向物流商申請正式帳號，取得正式金鑰（綠界：MerchantID、HashKey、HashIV）。
2. 在 **production** 的後台 `/carrier-accounts` 新增正式帳號（不勾沙箱）、填寄件人資料。
3. 先用正式帳號建一筆真實的測試單（自己寄給自己），確認建單、標籤、回調、webhook 都正常。
4. 確認後把正式帳號設為預設；沙箱帳號可保留，但不要設為預設。
5. 綠界：確認正式後台設定的回調網址是 `https://<網域>/callbacks/ECPAY_CVS/<帳號 ID>`，並確認綠界連得到。

### webhook secret 輪替（某租戶）

後台 `/tenants` →「輪替 Webhook Secret」，新 secret 只顯示一次。**舊 secret 立即失效**：先跟上游約好時間，讓對方同時更新，否則期間的事件會驗簽失敗、進入重試（最後可用 `ops:redeliver-dead` 補）。

## 5. 常用查詢

```sql
-- 各狀態數量
SELECT status, count(*) FROM shipments GROUP BY status ORDER BY 2 DESC;

-- 某筆訂單（上游的 external_ref）的所有託運單與軌跡
SELECT s.id, s.status, s.tracking_number, s.last_error, t.raw_status, t.status AS mapped, t.occurred_at, t.applied
FROM shipments s LEFT JOIN tracking_events t ON t.shipment_id = s.id
WHERE s.external_ref = 'ORD-...' ORDER BY t.occurred_at;

-- 最近 24 小時驗簽失敗的回調
SELECT id, carrier_code, error, headers->>'x-forwarded-for' AS ip, received_at
FROM carrier_callbacks WHERE verified = false AND received_at > now() - interval '24 hours' ORDER BY id DESC;

-- 各租戶 webhook 狀態
SELECT tenant_id, status, count(*) FROM outbox_events GROUP BY 1, 2 ORDER BY 1, 2;
```

只讀查詢可以直接跑；要改資料請用後台或 `ops:*` 指令，它們會留操作紀錄（`audit_logs`）。
