CREATE TABLE handoff_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  carrier_account_id UUID NOT NULL REFERENCES carrier_accounts(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  created_by TEXT NOT NULL
);
CREATE INDEX handoff_batches_recent_idx ON handoff_batches (created_at DESC, id DESC);

CREATE TABLE handoff_batch_items (
  batch_id UUID NOT NULL REFERENCES handoff_batches(id),
  shipment_id UUID NOT NULL REFERENCES shipments(id),
  position INTEGER NOT NULL,
  external_ref TEXT NOT NULL,
  tracking_number TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'HANDED_OVER', 'MISSING')),
  checked_at TIMESTAMPTZ,
  checked_by TEXT,
  PRIMARY KEY (batch_id, shipment_id),
  UNIQUE (batch_id, position),
  CHECK ((status = 'PENDING' AND checked_at IS NULL AND checked_by IS NULL)
    OR (status <> 'PENDING' AND checked_at IS NOT NULL AND checked_by IS NOT NULL))
);

CREATE UNIQUE INDEX handoff_batch_items_active_shipment_idx ON handoff_batch_items (shipment_id)
  WHERE status <> 'MISSING';
