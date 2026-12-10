ALTER TABLE shipments
  ADD COLUMN submission_started BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN draft_revision INTEGER NOT NULL DEFAULT 0;

UPDATE shipments s
SET submission_started = TRUE
WHERE s.attempt_count > 0
   OR s.tracking_number IS NOT NULL
   OR s.carrier_shipment_id IS NOT NULL
   OR s.status NOT IN ('CREATED', 'CANCELLED')
   OR EXISTS (
     SELECT 1 FROM audit_logs a WHERE a.target_id = s.id AND a.action = 'shipment.retry'
   );
