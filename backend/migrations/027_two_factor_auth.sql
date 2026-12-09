ALTER TABLE users
ADD COLUMN IF NOT EXISTS two_factor_enabled boolean NOT NULL DEFAULT false,
ADD COLUMN IF NOT EXISTS two_factor_secret text,
ADD COLUMN IF NOT EXISTS two_factor_verified_at timestamptz;

CREATE TABLE IF NOT EXISTS two_factor_recovery_codes (
id bigserial PRIMARY KEY,
tenant_id text NOT NULL DEFAULT 'default_tenant',
user_id integer NOT NULL,
code_hash text NOT NULL,
used_at timestamptz,
created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_two_factor_recovery_codes_user
ON two_factor_recovery_codes (tenant_id, user_id);
