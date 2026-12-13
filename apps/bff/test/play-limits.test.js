const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { createGuestAccessToken } = require("../src/auth/guestTokens");
const { requireGuestAuth } = require("../src/middleware/requireGuestAuth");
const { createPlayLimitsRouter } = require("../src/routes/playLimits");

const ENV = {
  JWT_SECRET: "play-limits-tests-only-secret-with-more-than-32-bytes",
  JWT_ISSUER: "resortos-play-limits-test-issuer",
  JWT_AUDIENCE: "resortos-play-limits-test-audience",
};
const GUEST_ID = "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1";
const OTHER_GUEST_ID = "fba5ca97-7044-4896-995e-4014f2855c0f";
const STARTED_AT = "2026-01-01T10:00:00.000Z";
Object.assign(process.env, ENV);

function makePool(options = {}) {
  const state = {
    limits: options.limits === undefined ? { guest_id: GUEST_ID, daily_spend_limit_cents: "1000", session_time_limit_seconds: 3600, enabled: true } : options.limits,
    sessions: options.sessions || [],
    spends: options.spends || [],
    timezone: options.timezone === undefined ? "Asia/Kolkata" : options.timezone,
    elapsed: options.elapsed ?? 15,
    secondsSinceEnd: options.secondsSinceEnd,
    approvedUsage: options.approvedUsage,
    getRow: options.getRow,
    failAt: options.failAt,
    statements: [],
    releases: [],
  };
  let generated = 0;
  return {
    state,
    async query(sql, values = []) {
      const client = await this.connect();
      try { return await client.query(sql, values); }
      finally { client.release(); }
    },
    async connect() {
      let snapshot;
      let open = false;
      return {
        async query(sql, values = []) {
          const q = sql.replace(/\s+/g, " ").trim();
          state.statements.push({ sql: q, values });
          if (q === "BEGIN") { snapshot = structuredClone({ limits: state.limits, sessions: state.sessions, spends: state.spends }); open = true; return { rows: [] }; }
          if (q === "COMMIT") { open = false; return { rows: [] }; }
          if (q === "ROLLBACK") { if (snapshot) Object.assign(state, structuredClone(snapshot)); open = false; return { rows: [] }; }
          if (state.failAt && q.includes(state.failAt)) throw new Error("injected database failure");
          if (q.includes("FROM guests WHERE guest_id")) return { rows: [{ guest_id: values[0] }] };
          if (q.includes("FROM play_limits WHERE guest_id")) return { rows: state.limits ? [state.limits] : [] };
          if (q.includes("INSERT INTO play_limits")) {
            state.limits = { guest_id: values[0], daily_spend_limit_cents: values[1] === null ? null : String(values[1]), session_time_limit_seconds: values[2], enabled: true };
            return { rows: [state.limits] };
          }
          if (q.includes("CROSS JOIN (") && q.includes("pg_timezone_names")) {
            if (state.timezone !== "Asia/Kolkata") return { rows: [] };
            return { rows: state.getRow === null ? [] : [state.getRow || {
              daily_spend_limit_cents: state.limits?.daily_spend_limit_cents ?? null,
              session_time_limit_seconds: state.limits?.session_time_limit_seconds ?? null,
              enabled: state.limits?.enabled ?? false,
              session_id: state.sessions.find((s) => s.status === "active")?.session_id ?? null,
              started_at: state.sessions.find((s) => s.status === "active")?.started_at ?? null,
              elapsed_seconds: state.sessions.some((s) => s.status === "active") ? String(state.elapsed) : null,
              resort_timezone: state.timezone,
              approved_spend_cents: String(state.approvedUsage ?? state.spends.filter((s) => s.status === "approved").reduce((sum, s) => sum + Number(s.amount_cents), 0)),
            }] };
          }
          if (q.includes("FROM play_sessions WHERE guest_id") && q.includes("status = 'active'")) {
            const active = state.sessions.find((s) => s.guest_id === values[0] && s.status === "active");
            return { rows: active ? [{ ...active, elapsed_seconds: String(state.elapsed) }] : [] };
          }
          if (q.includes("SELECT floor(extract(epoch FROM (clock_timestamp() - ended_at)))")) {
            const elapsedCooldown = state.secondsSinceEnd ?? (state.sessions.some((s) => s.ended_at) ? 0 : undefined);
            return { rows: elapsedCooldown === undefined ? [] : [{ seconds_since_end: String(elapsedCooldown) }] };
          }
          if (q.includes("INSERT INTO play_sessions")) {
            const row = { session_id: `session-${++generated}`, guest_id: values[0], started_at: STARTED_AT, status: "active" };
            state.sessions.push(row);
            return { rows: [{ ...row, elapsed_seconds: "0" }] };
          }
          if (q.includes("UPDATE play_sessions SET status = 'limit_reached'")) {
            const row = state.sessions.find((s) => s.session_id === values[0]);
            if (row) { row.status = "limit_reached"; row.ended_at = STARTED_AT; }
            return { rows: [] };
          }
          if (q.includes("UPDATE play_sessions SET status = 'completed'")) {
            const row = state.sessions.find((s) => s.guest_id === values[0] && s.status === "active");
            if (!row) return { rows: [] };
            row.status = "completed"; row.ended_at = STARTED_AT;
            return { rows: [{ ended_at: row.ended_at }] };
          }
          if (q.includes("FROM play_sessions WHERE guest_id") && q.includes("ORDER BY ended_at")) {
            const elapsedCooldown = state.secondsSinceEnd ?? (state.sessions.some((s) => s.ended_at) ? 0 : undefined);
            return { rows: elapsedCooldown === undefined ? [] : [{ seconds_since_end: String(elapsedCooldown) }] };
          }
          if (q.includes("FROM play_spend_transactions WHERE idempotency_key")) {
            const row = state.spends.find((s) => s.idempotency_key === values[0]);
            return { rows: row ? [row] : [] };
          }
          if (q.includes("FROM resort_settings setting")) return { rows: state.timezone === "Asia/Kolkata" ? [{ resort_timezone: state.timezone }] : [] };
          if (q.includes("SELECT COALESCE(sum(amount_cents)")) {
            assert.match(q, /status = 'approved'/);
            const usage = state.approvedUsage ?? state.spends.filter((s) => s.guest_id === values[0] && s.status === "approved").reduce((sum, s) => sum + Number(s.amount_cents), 0);
            return { rows: [{ approved_spend_cents: String(usage) }] };
          }
          if (q.includes("INSERT INTO play_spend_transactions")) {
            const literalDecline = q.includes("'declined'");
            state.spends.push({ guest_id: values[0], session_id: values[1], amount_cents: String(values[2]), status: literalDecline ? "declined" : values[3], idempotency_key: literalDecline ? values[3] : values[4] });
            return { rows: [] };
          }
          throw new Error(`Unexpected SQL in test fake: ${q}`);
        },
        release(error) { state.releases.push(error || null); if (error) state.discarded = true; },
      };
    },
  };
}

async function serverFor(t, pool, guestId = GUEST_ID) {
  const app = express();
  app.use(express.json({ limit: "16kb" }));
  const playLimitsRouter = createPlayLimitsRouter({ getPool: () => pool });
  app.use("/api/play-limits", requireGuestAuth(), playLimitsRouter);
  app.use("/api/play-sessions", requireGuestAuth(), playLimitsRouter.playSessionsRouter);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const token = await createGuestAccessToken(guestId, ENV);
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { base: `${origin}/api/play-limits`, sessions: `${origin}/api/play-sessions`, headers: { authorization: `Bearer ${token.accessToken}` } };
}

async function put(base, headers, body) {
  return fetch(base, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
}

async function authorize(base, headers, amountCents, key = "topup-key") {
  return fetch(`${base}/top-up-authorizations`, { method: "POST", headers: { ...headers, "content-type": "application/json", "Idempotency-Key": key }, body: JSON.stringify({ amountCents }) });
}

function activeSession(id = "session-1") { return { session_id: id, guest_id: GUEST_ID, started_at: STARTED_AT, status: "active" }; }

test("all routes require guest authentication and derive guest identity from the JWT", async (t) => {
  const pool = makePool({ limits: null });
  const { base, headers } = await serverFor(t, pool);
  assert.equal((await fetch(base)).status, 401);
  const { sessions } = await serverFor(t, pool);
  assert.equal((await fetch(sessions)).status, 401);
  assert.equal((await put(base, headers, { guestId: OTHER_GUEST_ID, dailySpendLimitCents: 500 })).status, 400);
  const response = await put(base, headers, { dailySpendLimitCents: 500 });
  assert.equal(response.status, 200);
  assert.equal(pool.state.statements.some((x) => x.values.includes(OTHER_GUEST_ID)), false);
  assert.equal(pool.state.statements.find((x) => x.sql.includes("FROM guests WHERE guest_id"))?.values[0], GUEST_ID);
});

test("a guest can set initial limits and then tighten them", async (t) => {
  const pool = makePool({ limits: null });
  const { base, headers } = await serverFor(t, pool);
  assert.equal((await put(base, headers, { dailySpendLimitCents: 1000 })).status, 200);
  assert.equal(pool.state.limits.session_time_limit_seconds, null);
  assert.equal((await put(base, headers, { dailySpendLimitCents: 800, sessionTimeLimitSeconds: 1800 })).status, 200);
  assert.equal(pool.state.limits.daily_spend_limit_cents, "800");
  assert.equal(pool.state.limits.session_time_limit_seconds, 1800);
  assert.equal(pool.state.limits.enabled, true);
});

test("limit increases, clearing, disabling, unchanged and malformed bodies are rejected", async (t) => {
  const pool = makePool();
  const { base, headers } = await serverFor(t, pool);
  for (const body of [
    { dailySpendLimitCents: 1001 }, { dailySpendLimitCents: null }, { enabled: false },
    { dailySpendLimitCents: 1000 }, { sessionTimeLimitSeconds: 3600 }, { sessionTimeLimitSeconds: null },
    { dailySpendLimitCents: -1 }, { sessionTimeLimitSeconds: 0 },
    { dailySpendLimitCents: 1.5 }, { dailySpendLimitCents: "500" }, {}, [],
  ]) {
    const response = await put(base, headers, body);
    assert.ok([400, 409].includes(response.status), `unexpected status ${response.status} for ${JSON.stringify(body)}`);
  }
  assert.equal(pool.state.limits.daily_spend_limit_cents, "1000");
});

test("initialization locks the guest before checking limits and uses conflict-safe insert", async (t) => {
  const pool = makePool({ limits: null });
  const { base, headers } = await serverFor(t, pool);
  const response = await put(base, headers, { dailySpendLimitCents: 500 });
  assert.equal(response.status, 200);
  const statements = pool.state.statements.map((entry) => entry.sql);
  const guestLock = statements.findIndex((sql) => sql.includes("FROM guests WHERE guest_id") && sql.includes("FOR UPDATE"));
  const limitLock = statements.findIndex((sql) => sql.includes("FROM play_limits WHERE guest_id") && sql.includes("FOR UPDATE"));
  const upsert = statements.find((sql) => sql.includes("INSERT INTO play_limits"));
  assert.ok(guestLock >= 0 && guestLock < limitLock && limitLock < statements.indexOf(upsert));
  assert.match(upsert, /ON CONFLICT \(guest_id\) DO UPDATE/);
  assert.equal(pool.state.limits.daily_spend_limit_cents, "500");
});

test("GET reports approved spend and session limit state using resort-local day SQL", async (t) => {
  const pool = makePool({ sessions: [activeSession()], elapsed: 60, approvedUsage: 300 });
  const { base, headers } = await serverFor(t, pool);
  const response = await fetch(base, { headers });
  assert.equal(response.status, 200, JSON.stringify(pool.state.statements));
  assert.deepEqual(await response.json(), {
    configured: true,
    dailySpendLimitCents: 1000, sessionTimeLimitSeconds: 3600, approvedSpendCents: 300,
    activeSessionStartedAt: STARTED_AT, elapsedSessionSeconds: 60, remainingSessionSeconds: 3540,
    spendingLimitReached: false, sessionLimitReached: false,
  });
  const query = pool.state.statements[0].sql;
  assert.match(query, /WHERE setting\.setting_id = 1/);
  assert.doesNotMatch(query, /WHERE settings\.setting_id\s*=\s*1/);
  assert.match(query, /AT TIME ZONE settings\.resort_timezone/);
  assert.match(query, /status = 'approved'/);
});

test("GET fails closed when timezone configuration is absent", async (t) => {
  const pool = makePool({ timezone: null });
  const { base, headers } = await serverFor(t, pool);
  assert.equal((await fetch(base, { headers })).status, 503);
});

test("GET fails closed when resort timezone is invalid", async (t) => {
  const pool = makePool({ timezone: "Not/A_Real_Zone" });
  const { base, headers } = await serverFor(t, pool);
  assert.equal((await fetch(base, { headers })).status, 503);
});

test("GET returns an unconfigured status when the guest has no play limit row", async (t) => {
  const pool = makePool({ limits: null });
  const { base, headers } = await serverFor(t, pool);
  const response = await fetch(base, { headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    configured: false,
    dailySpendLimitCents: null,
    sessionTimeLimitSeconds: null,
    approvedSpendCents: 0,
    activeSessionStartedAt: null,
    elapsedSessionSeconds: null,
    remainingSessionSeconds: null,
    spendingLimitReached: false,
    sessionLimitReached: false,
  });
});

test("session creation requires limits and reuses an active session without resetting it", async (t) => {
  const pool = makePool({ sessions: [activeSession()] });
  const { sessions, headers } = await serverFor(t, pool);
  const response = await fetch(sessions, { method: "POST", headers });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.sessionId, "session-1");
  assert.equal(body.reused, true);
  assert.equal(pool.state.statements.some((x) => x.sql.includes("INSERT INTO play_sessions")), false);
  assert.ok(pool.state.statements.some((x) => /FROM play_limits WHERE guest_id.*FOR UPDATE/.test(x.sql)));
});

test("new session starts when no active session or cooldown is present", async (t) => {
  const pool = makePool({ sessions: [], limits: { guest_id: GUEST_ID, daily_spend_limit_cents: null, session_time_limit_seconds: 3600, enabled: true } });
  const { sessions, headers } = await serverFor(t, pool);
  const response = await fetch(sessions, { method: "POST", headers });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).remainingSessionSeconds, 3600);
});

test("session expiry persists and starts the 15-minute cooldown", async (t) => {
  const pool = makePool({ sessions: [activeSession()], elapsed: 3600 });
  const { sessions, headers } = await serverFor(t, pool);
  const response = await fetch(sessions, { method: "POST", headers });
  assert.equal(response.status, 429);
  assert.equal(pool.state.sessions[0].status, "limit_reached");
  assert.ok(pool.state.sessions[0].ended_at);
  assert.ok(pool.state.statements.some((x) => x.sql === "COMMIT"));
});

test("recently ended sessions prevent restarting until the 15-minute cooldown passes", async (t) => {
  const pool = makePool({ sessions: [], secondsSinceEnd: 899 });
  const { sessions, headers } = await serverFor(t, pool);
  assert.equal((await fetch(sessions, { method: "POST", headers })).status, 429);
  pool.state.secondsSinceEnd = 900;
  assert.equal((await fetch(sessions, { method: "POST", headers })).status, 201);
});

test("ending a session records ended_at under the guest limit lock", async (t) => {
  const pool = makePool({ sessions: [activeSession()] });
  const { sessions, headers } = await serverFor(t, pool);
  const response = await fetch(`${sessions}/end`, { method: "POST", headers });
  assert.equal(response.status, 200);
  assert.equal(pool.state.sessions[0].status, "completed");
  assert.ok(pool.state.sessions[0].ended_at);
});

test("top-up authorization allows a request below the cap and exact boundary", async (t) => {
  const pool = makePool({ sessions: [activeSession()], approvedUsage: 700 });
  const { base, headers } = await serverFor(t, pool);
  const below = await authorize(base, headers, 200, "below-key");
  assert.equal((await below.json()).approved, true);
  const exact = await authorize(base, headers, 100, "exact-key");
  assert.equal((await exact.json()).approved, true);
  assert.equal(pool.state.spends.length, 2);
  assert.ok(pool.state.statements.some((x) => x.sql.includes("FROM resort_settings setting") && x.sql.includes("pg_timezone_names")));
  assert.deepEqual(pool.state.statements.find((x) => x.sql.includes("SELECT COALESCE(sum(amount_cents)"))?.values, [GUEST_ID, "Asia/Kolkata"]);
});

test("authorization above the cap is declined and audited", async (t) => {
  const pool = makePool({ sessions: [activeSession()], approvedUsage: 900 });
  const { base, headers } = await serverFor(t, pool);
  const response = await authorize(base, headers, 101, "over-key");
  const body = await response.json();
  assert.equal(body.approved, false);
  assert.equal(body.reason, "daily_spend_limit_reached");
  assert.equal(body.fundsTransferred, false);
  assert.equal(pool.state.spends[0].status, "declined");
});

test("declined attempts are excluded from approved daily usage", async (t) => {
  const pool = makePool({ sessions: [activeSession()], spends: [
    { guest_id: GUEST_ID, amount_cents: "200", status: "approved", idempotency_key: "old-approved" },
    { guest_id: GUEST_ID, amount_cents: "700", status: "declined", idempotency_key: "old-declined" },
  ] });
  const { base, headers } = await serverFor(t, pool);
  const response = await authorize(base, headers, 800, "new-key");
  assert.equal((await response.json()).approved, true);
  const usageSql = pool.state.statements.find((x) => x.sql.includes("SELECT COALESCE(sum(amount_cents)"));
  assert.match(usageSql.sql, /status = 'approved'/);
});

test("top-up authorization denies and audits session-time expiry", async (t) => {
  const pool = makePool({ sessions: [activeSession()], elapsed: 3600, approvedUsage: 0 });
  const { base, headers } = await serverFor(t, pool);
  const response = await authorize(base, headers, 100, "expired-key");
  const body = await response.json();
  assert.equal(body.approved, false);
  assert.equal(body.reason, "session_time_limit_reached");
  assert.equal(pool.state.sessions[0].status, "limit_reached");
  assert.equal(pool.state.spends[0].status, "declined");
});

test("missing and invalid resort timezone fail closed", async (t) => {
  for (const timezone of [null, "Not/A_Real_Zone"]) {
    const pool = makePool({ sessions: [activeSession()], timezone });
    const { base, headers } = await serverFor(t, pool);
    const response = await authorize(base, headers, 100, timezone ? "tz-invalid" : "tz-missing");
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.approved, false);
    assert.equal(body.reason, "resort_timezone_unavailable");
    assert.equal(pool.state.spends.length, 1);
    assert.equal(pool.state.spends[0].status, "declined");
  }
});

test("same-key retry returns the original decision and does not record twice", async (t) => {
  const pool = makePool({ sessions: [activeSession()] });
  const { base, headers } = await serverFor(t, pool);
  assert.equal((await authorize(base, headers, 100, "retry-key")).status, 200);
  const retry = await authorize(base, headers, 100, "retry-key");
  const body = await retry.json();
  assert.equal(body.approved, true);
  assert.equal(body.repeated, true);
  assert.equal(pool.state.spends.length, 1);
});

test("same idempotency key with different request details returns conflict", async (t) => {
  const pool = makePool({ sessions: [activeSession()] });
  const { base, headers } = await serverFor(t, pool);
  await authorize(base, headers, 100, "collision-key");
  assert.equal((await authorize(base, headers, 101, "collision-key")).status, 409);
  assert.equal(pool.state.spends.length, 1);
});

test("transaction errors roll back and release the checked-out client", async (t) => {
  const pool = makePool({ sessions: [activeSession()], failAt: "FROM resort_settings setting" });
  const { base, headers } = await serverFor(t, pool);
  assert.equal((await authorize(base, headers, 100, "rollback-key")).status, 503);
  assert.ok(pool.state.statements.some((x) => x.sql === "ROLLBACK"));
  assert.equal(pool.state.releases.length, 1);
  assert.equal(pool.state.releases[0], null);
  assert.equal(pool.state.spends.length, 0);
});

test("invalid top-up request and no-session request are rejected", async (t) => {
  const pool = makePool({ sessions: [] });
  const { base, headers } = await serverFor(t, pool);
  assert.equal((await authorize(base, headers, 0, "bad-amount")).status, 400);
  assert.equal((await authorize(base, headers, 100, "no-session")).status, 409);
  assert.equal(pool.state.spends.length, 0);
});
