const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { createOperatorCampaignRouter, createGuestCampaignRouter } = require("../src/routes/campaigns");
const { hashReservationPass, RESERVATION_PASS_GRACE_SECONDS } = require("../src/reservations/reservationPasses");

const OPERATOR_ID = "63951ecb-1241-4331-a0a5-6228d8e6c679";
const GUEST_ID = "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1";
const ACTIVITY_ID = "c437f56c-3bcc-477b-9075-c58fbad58ba9";
const CAMPAIGN_ID = "e8d79963-139e-46eb-97e8-968f22c488d6";

async function start(t, app) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

function operatorTestApp(pool, verifyPass) {
  const app = express();
  app.use(express.json());
  app.use((request, _response, next) => { request.auth = { operatorId: OPERATOR_ID }; next(); });
  app.use("/api/operator", createOperatorCampaignRouter({ getPool: () => pool, verifyPass }));
  return app;
}

test("check-in trims only surrounding pass whitespace before verification and hash comparison", async (t) => {
  const expectedToken = "test.pass-token";
  const receivedTokens = [];
  const endsAt = new Date(Date.now() + 60 * 60_000);
  const pass = {
    reservationId: "97081718-9b0c-4d4e-a89c-a78acba52242",
    expiresAt: Math.floor((endsAt.getTime() + RESERVATION_PASS_GRACE_SECONDS * 1000) / 1000),
  };
  const statements = [];
  const pool = {
    async connect() {
      return {
        async query(sql) {
          const query = sql.replace(/\s+/g, " ").trim();
          statements.push(query);
          if (query === "BEGIN" || query === "ROLLBACK") return { rows: [] };
          if (query.includes("FOR UPDATE OF r,e")) return { rows: [{
            reservation_id: pass.reservationId,
            guest_id: GUEST_ID,
            activity_id: ACTIVITY_ID,
            status: "confirmed",
            qr_pass_token_hash: hashReservationPass(expectedToken),
            completed_at: null,
            starts_at: new Date(Date.now() + 5 * 60_000),
            ends_at: endsAt,
            event_status: "scheduled",
            activity_name: "Guided Scuba",
            activity_category: "water sports",
          }] };
          throw new Error("Unexpected test query");
        },
        release() {},
      };
    },
  };
  const verifyPass = async (token) => {
    receivedTokens.push(token);
    if (token !== expectedToken) throw new Error("Pass did not match test fixture");
    return pass;
  };
  const base = await start(t, operatorTestApp(pool, verifyPass));
  const response = await fetch(`${base}/api/operator/reservations/check-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ passToken: ` \n\t${expectedToken}\r\n ` }),
  });

  // The token passed signature verification and matched the stored hash. The
  // request is rejected only because this fixture's event has not started.
  assert.equal(response.status, 409);
  assert.deepEqual(receivedTokens, [expectedToken]);
  assert.ok(statements.includes("ROLLBACK"));
});

test("check-in rejects a token that is empty after surrounding whitespace is trimmed", async (t) => {
  let verifierCalled = false;
  const base = await start(t, operatorTestApp({}, async () => { verifierCalled = true; }));
  const response = await fetch(`${base}/api/operator/reservations/check-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ passToken: " \n\t\r " }),
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A valid reservation pass is required." });
  assert.equal(verifierCalled, false);
});

test("check-in preserves invalid internal token characters for verification to reject", async (t) => {
  const malformedToken = "part-one. part-two.part-three";
  let verifierInput;
  const base = await start(t, operatorTestApp({}, async (token) => {
    verifierInput = token;
    throw new Error("Malformed test pass");
  }));
  const response = await fetch(`${base}/api/operator/reservations/check-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ passToken: ` \t${malformedToken}\n` }),
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Reservation pass is invalid or unavailable." });
  assert.equal(verifierInput, malformedToken);
});

test("unexpected check-in errors log only SQL code and constraint metadata", async (t) => {
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => { console.error = originalError; });
  const databaseError = Object.assign(new Error("database detail must not be logged"), {
    code: "42P08", constraint: "activity_completions_source_reference_key",
  });
  const pool = {
    async connect() {
      return {
        async query(sql) {
          if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [] };
          throw databaseError;
        },
        release() {},
      };
    },
  };
  const token = "sensitive-pass-token-for-test";
  const base = await start(t, operatorTestApp(pool, async () => ({
    reservationId: "97081718-9b0c-4d4e-a89c-a78acba52242",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  })));
  const response = await fetch(`${base}/api/operator/reservations/check-in`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ passToken: token }),
  });

  assert.equal(response.status, 500);
  assert.deepEqual(logged, [["Operator reservation check-in failed.", {
    code: "42P08", constraint: "activity_completions_source_reference_key",
  }]]);
  assert.equal(JSON.stringify(logged).includes(token), false);
  assert.equal(JSON.stringify(logged).includes(databaseError.message), false);
});

test("operator can create, list, activate and inspect campaign analytics", async (t) => {
  const queries = [];
  const campaign = {
    campaign_id: CAMPAIGN_ID, activity_id: ACTIVITY_ID, name: "Ocean discovery",
    description: "Verified scuba completion", bonus_points: "40",
    starts_at: "2026-01-01T00:00:00.000Z", ends_at: "2027-01-01T00:00:00.000Z",
    eligibility_rules: { minimumTier: "silver" }, max_total_claims: 20,
    max_claims_per_guest: 1, status: "draft", created_at: "2026-01-01T00:00:00.000Z",
  };
  const pool = { async query(sql, values) {
    queries.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
    if (sql.includes("FROM activities") && !sql.includes("activity_id = $1")) {
      return { rows: [{ activity_id: ACTIVITY_ID, name: "Guided Scuba", category: "water sports" }] };
    }
    if (sql.includes("FROM activities")) return { rows: [{ activity_id: ACTIVITY_ID, name: "Guided Scuba", category: "water sports" }] };
    if (sql.includes("INSERT INTO campaigns")) return { rows: [campaign] };
    if (sql.includes("activity_name") && sql.includes("verified_completions")) {
      return { rows: [{ ...campaign, activity_name: "Guided Scuba", claims: 2, verified_completions: 3 }] };
    }
    if (sql.startsWith("UPDATE campaigns")) return { rows: [{ ...campaign, status: values[2] }] };
    if (sql.includes("AS verified_completions")) return { rows: [{ campaign_id: CAMPAIGN_ID, max_total_claims: 20,
      claims: 2, points_awarded: "80", verified_completions: 3 }] };
    throw new Error(`Unexpected SQL: ${sql}`);
  } };
  const base = await start(t, operatorTestApp(pool));
  const activities = await fetch(`${base}/api/operator/activities`);
  assert.equal(activities.status, 200);
  assert.deepEqual(await activities.json(), { activities: [{
    activityId: ACTIVITY_ID, name: "Guided Scuba", category: "water sports",
  }] });
  const created = await fetch(`${base}/api/operator/campaigns`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ activityId: ACTIVITY_ID, name: campaign.name, description: campaign.description,
      bonusPoints: 40, startsAt: campaign.starts_at, endsAt: campaign.ends_at,
      eligibilityRules: { minimumTier: "silver" }, maxTotalClaims: 20, maxClaimsPerGuest: 1 }),
  });
  assert.equal(created.status, 201);
  const insertCall = queries.find((query) => query.sql.includes("INSERT INTO campaigns"));
  assert.ok(insertCall);
  assert.equal(insertCall.values[0], OPERATOR_ID);
  assert.equal((await created.json()).campaign.status, "draft");

  const listed = await fetch(`${base}/api/operator/campaigns`);
  assert.equal(listed.status, 200);
  assert.equal((await listed.json()).campaigns[0].verifiedCompletions, 3);

  const activated = await fetch(`${base}/api/operator/campaigns/${CAMPAIGN_ID}/status`, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "active" }),
  });
  assert.equal(activated.status, 200);
  assert.equal((await activated.json()).campaign.status, "active");
  assert.match(queries.find((query) => query.sql.startsWith("UPDATE campaigns")).sql, /ends_at > now\(\)/);

  const analytics = await fetch(`${base}/api/operator/campaigns/${CAMPAIGN_ID}/analytics`);
  assert.equal(analytics.status, 200);
  assert.deepEqual(await analytics.json(), {
    campaignId: CAMPAIGN_ID, claims: 2, verifiedCompletions: 3,
    pointsAwarded: "80", remainingRewards: 18,
  });
});

test("campaign creation rejects gambling activities and invalid tier rules", async (t) => {
  let insertCount = 0;
  let category = "casino gaming";
  const pool = { async query(sql) {
    if (sql.includes("FROM activities")) return { rows: [{ activity_id: ACTIVITY_ID, name: "Casino", category }] };
    if (sql.includes("INSERT INTO campaigns")) { insertCount += 1; return { rows: [] }; }
    throw new Error("Unexpected SQL");
  } };
  const base = await start(t, operatorTestApp(pool));
  const body = { activityId: ACTIVITY_ID, name: "Bonus", description: "", bonusPoints: 10,
    startsAt: "2026-01-01T00:00:00Z", endsAt: "2027-01-01T00:00:00Z",
    eligibilityRules: {}, maxTotalClaims: 10, maxClaimsPerGuest: 1 };
  const gambling = await fetch(`${base}/api/operator/campaigns`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal(gambling.status, 400);
  category = "spa";
  const invalidRules = await fetch(`${base}/api/operator/campaigns`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, eligibilityRules: { minimumTier: "vip" } }),
  });
  assert.equal(invalidRules.status, 400);
  const invalidDates = await fetch(`${base}/api/operator/campaigns`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, startsAt: "2027-01-01T00:00:00Z", endsAt: "2026-01-01T00:00:00Z" }),
  });
  assert.equal(invalidDates.status, 400);
  assert.equal(insertCount, 0);
});

test("guest campaign endpoints scope queries to authenticated guest", async (t) => {
  const calls = [];
  const pool = { async query(sql, values) {
    calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
    if (sql.includes("FROM campaigns c JOIN activities")) {
      return { rows: [{ campaign_id: CAMPAIGN_ID, activity_id: ACTIVITY_ID,
        activity_name: "Guided Scuba", activity_category: "water sports", name: "Ocean discovery",
        description: "Verified completion", bonus_points: "40", starts_at: new Date(), ends_at: new Date(),
        eligibility_rules: { minimumTier: "silver" }, max_total_claims: 10, max_claims_per_guest: 1,
        tier: "gold", claims: 2, guest_claims: 0 }] };
    }
    if (sql.includes("FROM campaign_claims cl JOIN campaigns")) return { rows: [] };
    throw new Error("Unexpected SQL");
  } };
  const app = express();
  app.use((request, _response, next) => { request.auth = { guestId: GUEST_ID }; next(); });
  app.use("/api/campaigns", createGuestCampaignRouter({ getPool: () => pool }));
  const base = await start(t, app);
  const active = await fetch(`${base}/api/campaigns`);
  assert.equal(active.status, 200);
  const body = await active.json();
  assert.equal(body.campaigns[0].eligible, true);
  assert.equal(calls[0].values[0], GUEST_ID);
  assert.match(calls[0].sql, /c\.starts_at <= now\(\)/);
  assert.match(calls[0].sql, /c\.ends_at > now\(\)/);

  const history = await fetch(`${base}/api/campaigns/rewards`);
  assert.equal(history.status, 200);
  assert.deepEqual(calls[1].values, [GUEST_ID]);
  assert.match(calls[1].sql, /WHERE cl.guest_id=\$1/);
});
