CREATE TABLE return_receipts (
  shipment_id UUID PRIMARY KEY REFERENCES shipments(id),
  received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  received_by TEXT NOT NULL,
  note TEXT
);

CREATE INDEX shipments_return_workbench_idx ON shipments (updated_at DESC, id DESC)
  WHERE status IN ('RETURNING', 'RETURNED');
