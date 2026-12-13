BEGIN;

ALTER TABLE reservations
  ADD COLUMN party_size integer NOT NULL DEFAULT 1
  CONSTRAINT reservations_party_size_check CHECK (party_size >= 1);

COMMIT;
