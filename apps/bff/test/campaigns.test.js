const assert = require("node:assert/strict");
const test = require("node:test");
const { checkInReservation, tierMeetsMinimum, validRules } = require("../src/routes/campaigns");
const { hashReservationPass, RESERVATION_PASS_GRACE_SECONDS } = require("../src/reservations/reservationPasses");
const { provisionOperator, normalizeOperatorArguments, validatePassword } = require("../scripts/provision-operator");

const IDS = {
  reservation: "97081718-9b0c-4d4e-a89c-a78acba52242",
  guest: "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1",
  activity: "c437f56c-3bcc-477b-9075-c58fbad58ba9",
  campaign: "e8d79963-139e-46eb-97e8-968f22c488d6",
  account: "d7b8f632-89b7-466d-a0b1-15121b3e1234",
  operator: "63951ecb-1241-4331-a0a5-6228d8e6c679",
};

test("eligibility rules are limited to simple known loyalty tiers", () => {
  assert.equal(validRules({}), true);
  assert.equal(validRules({ minimumTier: "gold" }), true);
  assert.equal(validRules({ minimumTier: "unknown" }), false);
  assert.equal(validRules({ guestId: IDS.guest }), false);
  assert.equal(tierMeetsMinimum("platinum", { minimumTier: "gold" }), true);
  assert.equal(tierMeetsMinimum("silver", { minimumTier: "gold" }), false);
  assert.equal(tierMeetsMinimum("unlisted", {}), true);
});

test("operator provisioning uses a parameterized insert and validates secret input", async () => {
  assert.deepEqual(normalizeOperatorArguments([" Resort Operator ", " OPS@Example.Test "]), {
    displayName: "Resort Operator", email: "ops@example.test",
  });
  assert.throws(() => normalizeOperatorArguments(["only one"]), /Usage/);
  assert.throws(() => validatePassword("short"), /12 and 1024 bytes/);
  let values;
  const operatorId = await provisionOperator(
    { displayName: "Resort Operator", email: "ops@example.test" },
    "not-a-real-password",
    { query: async (sql, parameters) => {
      assert.match(sql, /INSERT INTO operators/);
      values = parameters;
      return { rows: [{ operator_id: IDS.operator }] };
    } },
    async (password) => `argon:${password}`
  );
  assert.equal(operatorId, IDS.operator);
  assert.deepEqual(values, ["Resort Operator", "ops@example.test", "argon:not-a-real-password"]);
});

function createCheckInPool({ failAt = null, existingTotalClaims = 0, existingGuestClaims = 0, tier = "gold" } = {}) {
  const now = Date.now();
  const state = {
    reservation: {
      reservation_id: IDS.reservation, guest_id: IDS.guest, activity_id: IDS.activity,
      status: "confirmed", qr_pass_token_hash: null, completed_at: null,
      starts_at: new Date(now - 60 * 60_000), ends_at: new Date(now - 5 * 60_000),
      event_status: "scheduled", activity_name: "Guided Scuba", activity_category: "water sports",
    },
    completion: null,
    claims: [],
    balance: 100,
    transactions: [],
  };
  const token = "signed-test-pass";
  state.reservation.qr_pass_token_hash = hashReservationPass(token);
  const end = state.reservation.ends_at.getTime();
  const pass = { reservationId: IDS.reservation, expiresAt: Math.floor((end + RESERVATION_PASS_GRACE_SECONDS * 1000) / 1000) };
  const releases = [];
  const statements = [];
  let completionInsert = null;
  let lockTail = Promise.resolve();

  const pool = {
    state,
    token,
    pass,
    releases,
    statements,
    async connect() {
      let unlock;
      let rollbackSnapshot;
      let hasLock = false;
      return {
        async query(sql, values = []) {
          const query = sql.replace(/\s+/g, " ").trim();
          statements.push(query);
          if (query === "BEGIN") {
            rollbackSnapshot = {
              reservation: { ...state.reservation }, completion: state.completion,
              claims: [...state.claims], balance: state.balance, transactions: [...state.transactions],
            };
            return { rows: [] };
          }
          if (query === "COMMIT") { unlock?.(); unlock = null; return { rows: [] }; }
          if (query === "ROLLBACK") {
            Object.assign(state, rollbackSnapshot);
            unlock?.(); unlock = null;
            return { rows: [] };
          }
          if (query.includes("FOR UPDATE OF r,e")) {
            const previous = lockTail;
            let release;
            lockTail = new Promise((resolve) => { release = resolve; });
            await previous;
            unlock = release;
            hasLock = true;
            return { rows: [{ ...state.reservation }] };
          }
          if (query.startsWith("SELECT ac.completion_id")) {
            return { rows: state.completion ? [{ completion_id: state.completion.completion_id,
              campaign_claim_id: state.claims[0]?.campaign_claim_id ?? null,
              points_awarded: state.claims[0]?.points_awarded ?? null }] : [] };
          }
          if (query.startsWith("UPDATE reservations")) {
            state.reservation.status = "completed";
            state.reservation.completed_at = new Date();
            return { rows: [{ completed_at: state.reservation.completed_at }] };
          }
          if (query.startsWith("INSERT INTO activity_completions")) {
            completionInsert = { query, values };
            state.completion = { completion_id: "0e48f6d3-73e4-4123-9772-648dfb28acd0" };
            return { rows: [{ ...state.completion, completed_at: new Date() }] };
          }
          if (query.startsWith("SELECT account_id, tier")) {
            return { rows: [{ account_id: IDS.account, tier }] };
          }
          if (query.startsWith("SELECT c.campaign_id, c.bonus_points")) {
            return { rows: [{ campaign_id: IDS.campaign, bonus_points: "25", eligibility_rules: { minimumTier: "silver" },
              max_total_claims: 5, max_claims_per_guest: 1 }] };
          }
          if (query.startsWith("SELECT count(*)::int AS total")) {
            return { rows: [{ total: existingTotalClaims + state.claims.length,
              guest_total: existingGuestClaims + state.claims.length }] };
          }
          if (query.startsWith("INSERT INTO campaign_claims")) {
            const row = { campaign_claim_id: "ed15882c-5449-4dc8-a69d-051aef676b83", points_awarded: "25" };
            state.claims.push(row);
            return { rows: [row] };
          }
          if (query.startsWith("UPDATE loyalty_accounts")) {
            if (failAt === "account") throw new Error("simulated account update failure");
            state.balance += Number(values[0]);
            return { rows: [] };
          }
          if (query.startsWith("INSERT INTO loyalty_transactions")) {
            if (failAt === "ledger") throw new Error("simulated ledger failure");
            state.transactions.push({ points_delta: values[2] });
            return { rows: [] };
          }
          throw new Error(`Unexpected test SQL: ${query}`);
        },
        release(error) { releases.push(error); if (hasLock) { unlock?.(); unlock = null; hasLock = false; } },
      };
    },
  };
  Object.defineProperty(pool, "completionInsert", { get: () => completionInsert });
  return pool;
}

test("trusted check-in atomically completes reservation and awards points with ledger entry", async () => {
  const pool = createCheckInPool();
  const result = await checkInReservation(pool, pool.pass, pool.token, IDS.operator);
  assert.equal(result.status, "completed");
  assert.equal(result.reward.pointsAwarded, "25");
  assert.equal(pool.state.reservation.status, "completed");
  assert.equal(pool.state.claims.length, 1);
  assert.equal(pool.state.balance, 125);
  assert.equal(pool.state.transactions.length, 1);
  assert.equal(pool.releases.length, 1);
  const campaignLock = pool.statements.findIndex((sql) => sql.includes("FOR UPDATE OF c"));
  const capCount = pool.statements.findIndex((sql) => sql.includes("count(*)::int AS total"));
  assert.ok(campaignLock >= 0 && campaignLock < capCount);
  assert.match(pool.statements[campaignLock], /starts_at <= now\(\).*ends_at > now\(\)/);
});

test("activity completion uses separate UUID and text parameter positions", async () => {
  const pool = createCheckInPool();
  await checkInReservation(pool, pool.pass, pool.token, IDS.operator);

  const insert = pool.completionInsert;
  assert.ok(insert);
  assert.match(insert.query, /VALUES \(\$1,\$2,\$3::uuid,'resortos-operator-checkin',\$4::text,\$5,now\(\),\$6\)/);
  assert.equal(insert.values[2], IDS.reservation);
  assert.equal(insert.values[3], IDS.reservation);
  assert.equal(typeof insert.values[3], "string");
  assert.ok(insert.values[4] instanceof Date);
  assert.equal(insert.values[5], IDS.operator);
});

test("repeat check-in is safe and does not add another campaign award", async () => {
  const pool = createCheckInPool();
  const first = await checkInReservation(pool, pool.pass, pool.token, IDS.operator);
  const second = await checkInReservation(pool, pool.pass, pool.token, IDS.operator);
  assert.equal(first.status, "completed");
  assert.equal(second.status, "already_completed");
  assert.equal(pool.state.claims.length, 1);
  assert.equal(pool.state.transactions.length, 1);
  assert.equal(pool.state.balance, 125);
});

test("failure during ledger insert rolls back completion, claim and balance and releases client", async () => {
  const pool = createCheckInPool({ failAt: "ledger" });
  await assert.rejects(checkInReservation(pool, pool.pass, pool.token, IDS.operator));
  assert.equal(pool.state.reservation.status, "confirmed");
  assert.equal(pool.state.completion, null);
  assert.equal(pool.state.claims.length, 0);
  assert.equal(pool.state.balance, 100);
  assert.equal(pool.releases.length, 1);
});

test("invalid QR pass cannot complete a reservation", async () => {
  const pool = createCheckInPool();
  await assert.rejects(
    checkInReservation(pool, pool.pass, "tampered-pass", IDS.operator),
    (error) => error.publicMessage === "Reservation pass is invalid or unavailable."
  );
  assert.equal(pool.state.reservation.status, "confirmed");
  assert.equal(pool.state.completion, null);
  assert.equal(pool.releases.length, 1);
});

test("ineligible guest or exhausted reward cap still completes activity without points", async () => {
  for (const pool of [
    createCheckInPool({ tier: "standard" }),
    createCheckInPool({ existingTotalClaims: 5 }),
    createCheckInPool({ existingGuestClaims: 1 }),
  ]) {
    const result = await checkInReservation(pool, pool.pass, pool.token, IDS.operator);
    assert.equal(result.status, "completed");
    assert.equal(result.reward, null);
    assert.equal(pool.state.reservation.status, "completed");
    assert.equal(pool.state.claims.length, 0);
    assert.equal(pool.state.balance, 100);
  }
});

test("concurrent scans serialize on the reservation and produce one award", async () => {
  const pool = createCheckInPool();
  const results = await Promise.all([
    checkInReservation(pool, pool.pass, pool.token, IDS.operator),
    checkInReservation(pool, pool.pass, pool.token, IDS.operator),
  ]);
  assert.deepEqual(results.map((result) => result.status).sort(), ["already_completed", "completed"]);
  assert.equal(pool.state.claims.length, 1);
  assert.equal(pool.state.transactions.length, 1);
  assert.equal(pool.state.balance, 125);
  assert.equal(pool.releases.length, 2);
});
