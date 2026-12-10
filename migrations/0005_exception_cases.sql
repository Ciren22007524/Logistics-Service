CREATE TABLE exception_cases (
  id BIGSERIAL PRIMARY KEY,
  shipment_id UUID UNIQUE REFERENCES shipments(id),
  outbox_event_id BIGINT UNIQUE REFERENCES outbox_events(id),
  owner_sub TEXT,
  owner_name TEXT,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  initial_error TEXT,
  CHECK (num_nonnulls(shipment_id, outbox_event_id) = 1),
  CHECK ((owner_sub IS NULL) = (owner_name IS NULL))
);
CREATE INDEX exception_cases_owner_idx ON exception_cases (owner_sub) WHERE owner_sub IS NOT NULL;

CREATE TABLE exception_case_activity (
  id BIGSERIAL PRIMARY KEY,
  case_id BIGINT NOT NULL REFERENCES exception_cases(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('claim', 'release', 'note')),
  actor_name TEXT NOT NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((action = 'note') = (note IS NOT NULL))
);
CREATE INDEX exception_case_activity_case_idx ON exception_case_activity (case_id, id DESC);
CREATE INDEX audit_logs_outbox_redeliver_idx ON audit_logs ((detail->>'event_id'), created_at)
  WHERE action = 'outbox.redeliver';
