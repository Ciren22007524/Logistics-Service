ALTER TABLE shipments
  ADD COLUMN label_error TEXT,
  ADD COLUMN label_failed_at TIMESTAMPTZ,
  ADD COLUMN label_attempt_count INTEGER;

ALTER TABLE carrier_callbacks
  ADD COLUMN last_attempt_at TIMESTAMPTZ,
  ADD COLUMN attempt_count INTEGER;

ALTER TABLE shipments ADD COLUMN stale_alerted_at TIMESTAMPTZ;
