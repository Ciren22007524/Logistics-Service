CREATE TABLE webhook_deliveries (
  id BIGSERIAL PRIMARY KEY,
  event_id BIGINT NOT NULL REFERENCES outbox_events(id) ON DELETE CASCADE,
  started_at TIMESTAMPTZ NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  http_status INTEGER,
  outcome TEXT NOT NULL CHECK (outcome IN ('sent', 'failed', 'dead', 'skipped')),
  error_code TEXT
);
CREATE INDEX webhook_deliveries_event_idx ON webhook_deliveries (event_id, id DESC);
