-- ResortOS transactional schema. Apply once to the ResortOS PostgreSQL database.
--
-- Before enabling daily spending limits, insert the resort's actual IANA
-- timezone into resort_settings. No resort timezone is assumed here.

CREATE TABLE guests (
  guest_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name text NOT NULL,
  email text UNIQUE,
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT guests_password_requires_email
    CHECK (
      password_hash IS NULL
      OR (email IS NOT NULL AND btrim(email) <> '')
    )
);

CREATE UNIQUE INDEX guests_email_lower_unique_idx
  ON guests (lower(email))
  WHERE email IS NOT NULL;

CREATE TABLE operators (
  operator_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name text NOT NULL,
  email text NOT NULL UNIQUE,
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A single-row setting keeps daily spend boundaries independent of server time.
CREATE TABLE resort_settings (
  setting_id smallint PRIMARY KEY DEFAULT 1 CHECK (setting_id = 1),
  resort_timezone text NOT NULL CHECK (btrim(resort_timezone) <> '')
);

COMMENT ON COLUMN resort_settings.resort_timezone IS
  'Set to the actual resort IANA timezone before enabling daily limits.';

CREATE TABLE loyalty_accounts (
  account_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guest_id uuid NOT NULL UNIQUE REFERENCES guests(guest_id),
  tier text NOT NULL DEFAULT 'standard',
  points_balance bigint NOT NULL DEFAULT 0 CHECK (points_balance >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, guest_id)
);

CREATE TABLE rewards (
  reward_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  points_cost bigint NOT NULL CHECK (points_cost > 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE activities (
  activity_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  category text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE events (
  event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  activity_id uuid NOT NULL REFERENCES activities(activity_id),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  capacity integer NOT NULL CHECK (capacity > 0),
  status text NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  UNIQUE (event_id, activity_id)
);

CREATE TABLE reservations (
  reservation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guest_id uuid NOT NULL REFERENCES guests(guest_id),
  event_id uuid NOT NULL,
  activity_id uuid NOT NULL,
  party_size integer NOT NULL DEFAULT 1 CHECK (party_size >= 1),
  status text NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('confirmed', 'completed', 'cancelled', 'no_show')),
  qr_pass_token_hash text UNIQUE,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CHECK (
    (status = 'completed' AND completed_at IS NOT NULL)
    OR (status <> 'completed' AND completed_at IS NULL)
  ),
  FOREIGN KEY (event_id, activity_id)
    REFERENCES events(event_id, activity_id),
  -- A guest may have one reservation row per event; party_size records seats.
  UNIQUE (guest_id, event_id),
  UNIQUE (reservation_id, guest_id),
  UNIQUE (reservation_id, guest_id, activity_id)
);

-- Completion records are inserted only after the BFF verifies the source.
-- Reservation-based completions must match the reservation's event activity.
CREATE TABLE activity_completions (
  completion_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guest_id uuid NOT NULL REFERENCES guests(guest_id),
  activity_id uuid NOT NULL REFERENCES activities(activity_id),
  reservation_id uuid UNIQUE,
  source_system text NOT NULL,
  source_reference text NOT NULL,
  completed_at timestamptz NOT NULL,
  verified_at timestamptz NOT NULL,
  verification_source text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_system, source_reference),
  UNIQUE (completion_id, guest_id, activity_id),
  FOREIGN KEY (reservation_id, guest_id, activity_id)
    REFERENCES reservations(reservation_id, guest_id, activity_id)
);

CREATE TABLE play_limits (
  guest_id uuid PRIMARY KEY REFERENCES guests(guest_id),
  daily_spend_limit_cents bigint CHECK (daily_spend_limit_cents >= 0),
  -- Maximum duration of one active session, not a daily time allowance.
  session_time_limit_seconds integer CHECK (session_time_limit_seconds > 0),
  enabled boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    NOT enabled
    OR daily_spend_limit_cents IS NOT NULL
    OR session_time_limit_seconds IS NOT NULL
  )
);

CREATE TABLE play_sessions (
  session_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guest_id uuid NOT NULL REFERENCES guests(guest_id),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'completed', 'cancelled', 'limit_reached')),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (status = 'active' AND ended_at IS NULL)
    OR (status <> 'active' AND ended_at IS NOT NULL)
  ),
  UNIQUE (session_id, guest_id)
);

CREATE TABLE play_spend_transactions (
  spend_transaction_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guest_id uuid NOT NULL,
  session_id uuid NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  status text NOT NULL CHECK (status IN ('approved', 'declined')),
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (session_id, guest_id)
    REFERENCES play_sessions(session_id, guest_id)
);

CREATE TABLE campaigns (
  campaign_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operator_id uuid NOT NULL REFERENCES operators(operator_id),
  activity_id uuid NOT NULL REFERENCES activities(activity_id),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  bonus_points bigint NOT NULL CHECK (bonus_points > 0),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  eligibility_rules jsonb NOT NULL DEFAULT '{}'::jsonb,
  max_total_claims integer CHECK (max_total_claims > 0),
  max_claims_per_guest integer NOT NULL DEFAULT 1
    CHECK (max_claims_per_guest > 0),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'active', 'paused', 'ended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  UNIQUE (campaign_id, activity_id),
  UNIQUE (campaign_id, bonus_points)
);

-- A claim is recorded only after backend verification. A completion can earn
-- at most one campaign reward across all campaigns.
CREATE TABLE campaign_claims (
  campaign_claim_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL,
  activity_id uuid NOT NULL,
  activity_completion_id uuid NOT NULL UNIQUE,
  guest_id uuid NOT NULL,
  points_awarded bigint NOT NULL CHECK (points_awarded > 0),
  verified_at timestamptz NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_claim_id, guest_id),
  UNIQUE (campaign_claim_id, points_awarded),
  FOREIGN KEY (campaign_id, activity_id)
    REFERENCES campaigns(campaign_id, activity_id),
  -- The claim amount must equal the campaign's configured bonus.
  FOREIGN KEY (campaign_id, points_awarded)
    REFERENCES campaigns(campaign_id, bonus_points),
  FOREIGN KEY (activity_completion_id, guest_id, activity_id)
    REFERENCES activity_completions(completion_id, guest_id, activity_id)
);

CREATE TABLE redemptions (
  redemption_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  guest_id uuid NOT NULL,
  reward_id uuid NOT NULL REFERENCES rewards(reward_id),
  points_cost bigint NOT NULL CHECK (points_cost > 0),
  status text NOT NULL DEFAULT 'completed'
    CHECK (status IN ('completed', 'cancelled', 'refunded')),
  refunded_at timestamptz,
  idempotency_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (status = 'refunded' AND refunded_at IS NOT NULL)
    OR (status <> 'refunded' AND refunded_at IS NULL)
  ),
  UNIQUE (redemption_id, account_id, guest_id),
  FOREIGN KEY (account_id, guest_id)
    REFERENCES loyalty_accounts(account_id, guest_id)
);

CREATE TABLE loyalty_transactions (
  transaction_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL,
  guest_id uuid NOT NULL,
  transaction_type text NOT NULL
    CHECK (transaction_type IN ('earn', 'redeem', 'refund', 'adjustment')),
  points_delta bigint NOT NULL CHECK (points_delta <> 0),
  idempotency_key text NOT NULL UNIQUE,
  campaign_claim_id uuid,
  redemption_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (transaction_type IN ('earn', 'refund') AND points_delta > 0)
    OR (transaction_type = 'redeem' AND points_delta < 0)
    OR transaction_type = 'adjustment'
  ),
  CHECK (campaign_claim_id IS NULL OR redemption_id IS NULL),
  CHECK (campaign_claim_id IS NULL OR transaction_type = 'earn'),
  CHECK (
    redemption_id IS NULL
    OR transaction_type IN ('redeem', 'refund')
  ),
  CHECK (
    transaction_type NOT IN ('redeem', 'refund')
    OR redemption_id IS NOT NULL
  ),
  FOREIGN KEY (account_id, guest_id)
    REFERENCES loyalty_accounts(account_id, guest_id),
  FOREIGN KEY (campaign_claim_id, guest_id)
    REFERENCES campaign_claims(campaign_claim_id, guest_id),
  FOREIGN KEY (campaign_claim_id, points_delta)
    REFERENCES campaign_claims(campaign_claim_id, points_awarded),
  FOREIGN KEY (redemption_id, account_id, guest_id)
    REFERENCES redemptions(redemption_id, account_id, guest_id)
);

-- A claim can produce only one points transaction.
CREATE UNIQUE INDEX loyalty_transactions_one_campaign_award_idx
  ON loyalty_transactions (campaign_claim_id)
  WHERE campaign_claim_id IS NOT NULL;

-- A redemption may have one debit and one refund, but not duplicate entries.
CREATE UNIQUE INDEX loyalty_transactions_one_redemption_debit_idx
  ON loyalty_transactions (redemption_id)
  WHERE redemption_id IS NOT NULL AND transaction_type = 'redeem';

CREATE UNIQUE INDEX loyalty_transactions_one_redemption_refund_idx
  ON loyalty_transactions (redemption_id)
  WHERE redemption_id IS NOT NULL AND transaction_type = 'refund';

CREATE INDEX loyalty_transactions_account_created_idx
  ON loyalty_transactions (account_id, created_at DESC);

CREATE INDEX redemptions_account_created_idx
  ON redemptions (account_id, created_at DESC);

CREATE INDEX events_activity_starts_idx
  ON events (activity_id, starts_at);

CREATE INDEX reservations_guest_status_idx
  ON reservations (guest_id, status);

CREATE INDEX reservations_event_status_idx
  ON reservations (event_id, status);

CREATE INDEX activity_completions_guest_activity_time_idx
  ON activity_completions (guest_id, activity_id, completed_at DESC);

CREATE UNIQUE INDEX play_sessions_one_active_per_guest_idx
  ON play_sessions (guest_id)
  WHERE status = 'active';

-- Declined attempts remain auditable but are excluded from this approved-only index.
CREATE INDEX play_spend_guest_time_idx
  ON play_spend_transactions (guest_id, created_at DESC)
  WHERE status = 'approved';

CREATE INDEX campaigns_activity_status_dates_idx
  ON campaigns (activity_id, status, starts_at, ends_at);

CREATE INDEX campaign_claims_campaign_guest_idx
  ON campaign_claims (campaign_id, guest_id);
