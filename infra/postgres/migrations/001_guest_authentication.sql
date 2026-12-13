BEGIN;

ALTER TABLE guests
  ADD COLUMN password_hash text;

ALTER TABLE guests
  ADD CONSTRAINT guests_password_requires_email
  CHECK (
    password_hash IS NULL
    OR (email IS NOT NULL AND btrim(email) <> '')
  );

CREATE UNIQUE INDEX guests_email_lower_unique_idx
  ON guests (lower(email))
  WHERE email IS NOT NULL;

COMMIT;
