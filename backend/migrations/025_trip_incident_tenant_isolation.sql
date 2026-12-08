ALTER TABLE trip_legs ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100);
UPDATE trip_legs l
SET tenant_id = t.tenant_id
FROM trips t
WHERE t.id = l.trip_id
  AND l.tenant_id IS DISTINCT FROM t.tenant_id;
UPDATE trip_legs SET tenant_id = 'default_tenant' WHERE tenant_id IS NULL;
ALTER TABLE trip_legs ALTER COLUMN tenant_id SET DEFAULT 'default_tenant';
ALTER TABLE trip_legs ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE trip_incidents ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(100);
UPDATE trip_incidents i
SET tenant_id = t.tenant_id
FROM trips t
WHERE t.id = i.trip_id
  AND i.tenant_id IS DISTINCT FROM t.tenant_id;
UPDATE trip_incidents SET tenant_id = 'default_tenant' WHERE tenant_id IS NULL;
ALTER TABLE trip_incidents ALTER COLUMN tenant_id SET DEFAULT 'default_tenant';
ALTER TABLE trip_incidents ALTER COLUMN tenant_id SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_trips_tenant_id_unique ON trips(tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_trip_legs_tenant_id_unique ON trip_legs(tenant_id, id);
CREATE INDEX IF NOT EXISTS idx_trip_legs_tenant_trip ON trip_legs(tenant_id, trip_id);
CREATE INDEX IF NOT EXISTS idx_trip_incidents_tenant_open ON trip_incidents(tenant_id, resolved_at);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'trip_legs_tenant_trip_fk'
          AND conrelid = 'trip_legs'::regclass
    ) THEN
        ALTER TABLE trip_legs
            ADD CONSTRAINT trip_legs_tenant_trip_fk
            FOREIGN KEY (tenant_id, trip_id)
            REFERENCES trips(tenant_id, id)
            ON DELETE CASCADE;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'trip_incidents_tenant_trip_fk'
          AND conrelid = 'trip_incidents'::regclass
    ) THEN
        ALTER TABLE trip_incidents
            ADD CONSTRAINT trip_incidents_tenant_trip_fk
            FOREIGN KEY (tenant_id, trip_id)
            REFERENCES trips(tenant_id, id)
            ON DELETE CASCADE;
    END IF;
END $$;
