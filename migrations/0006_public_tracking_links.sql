CREATE TABLE public_tracking_links (
  shipment_id UUID PRIMARY KEY REFERENCES shipments(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL
);
