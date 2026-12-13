BEGIN;

-- Existing operator rows remain unable to log in until securely provisioned.
ALTER TABLE operators
  ADD COLUMN IF NOT EXISTS password_hash text;

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';

COMMIT;
