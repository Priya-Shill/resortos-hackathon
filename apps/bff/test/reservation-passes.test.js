const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { createGuestAccessToken } = require("../src/auth/guestTokens");
const { requireGuestAuth } = require("../src/middleware/requireGuestAuth");
const { createReservationsRouter } = require("../src/routes/reservations");
const {
  RESERVATION_PASS_GRACE_SECONDS,
  createReservationPassToken,
  hashReservationPass,
  verifyReservationPass,
} = require("../src/reservations/reservationPasses");

const TEST_ENV = {
  JWT_SECRET: "reservation-pass-tests-only-secret-with-more-than-32-bytes",
  JWT_ISSUER: "resortos-reservation-pass-test-issuer",
  JWT_AUDIENCE: "resortos-reservation-pass-test-audience",
};
const GUEST_ID = "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1";
const OTHER_GUEST_ID = "fba5ca97-7044-4896-995e-4014f2855c0f";
const RESERVATION_ID = "97081718-9b0c-4d4e-a89c-a78acba52242";
const EVENT_ID = "e8d79963-139e-46eb-97e8-968f22c488d6";
const ACTIVITY_ID = "c437f56c-3bcc-477b-9075-c58fbad58ba9";
const EVENT_ENDS_AT = new Date(Date.now() + 2 * 60 * 60 * 1000);

Object.assign(process.env, TEST_ENV);

async function startTestServer(t, pool) {
  const app = express();
  app.use(express.json({ limit: "16kb" }));
  app.use(
    "/api/reservations",
    requireGuestAuth(),
    createReservationsRouter({ getPool: () => pool })
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function authHeaders(guestId = GUEST_ID) {
  const token = await createGuestAccessToken(guestId, TEST_ENV);
  return { authorization: `Bearer ${token.accessToken}` };
}

async function getPass(baseUrl, reservationId = RESERVATION_ID, guestId = GUEST_ID) {
  return fetch(`${baseUrl}/api/reservations/${reservationId}/pass`, {
    headers: await authHeaders(guestId),
  });
}

function createPassPool({
  reservation = {},
  verificationFailure = null,
} = {}) {
  const state = {
    reservation_id: RESERVATION_ID,
    guest_id: GUEST_ID,
    status: "confirmed",
    qr_pass_token_hash: null,
    event_status: "scheduled",
    ends_at: EVENT_ENDS_AT,
    ...reservation,
  };
  const statements = [];
  const releases = [];
  let lockTail = Promise.resolve();
  let connectCount = 0;
  let updateCount = 0;
  let verificationQueryCount = 0;

  async function acquireReservationLock() {
    const previous = lockTail;
    let unlock;
    lockTail = new Promise((resolve) => {
      unlock = resolve;
    });
    await previous;
    return unlock;
  }

  const pool = {
    state,
    statements,
    releases,
    get connectCount() { return connectCount; },
    get updateCount() { return updateCount; },
    get verificationQueryCount() { return verificationQueryCount; },
    async connect() {
      connectCount += 1;
      let unlockReservation = null;
      const client = {
        async query(sql, values = []) {
          statements.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
            if (sql === "COMMIT" || sql === "ROLLBACK") {
              unlockReservation?.();
              unlockReservation = null;
            }
            return { rows: [] };
          }
          if (sql.includes("FOR UPDATE OF r, e")) {
            unlockReservation = await acquireReservationLock();
            return values[0] === state.reservation_id && values[1] === state.guest_id
              ? { rows: [{ ...state }] }
              : { rows: [] };
          }
          if (sql.startsWith("UPDATE reservations")) {
            updateCount += 1;
            if (
              values[0] !== state.reservation_id ||
              values[1] !== state.guest_id ||
              state.status !== "confirmed" ||
              state.qr_pass_token_hash !== null
            ) {
              return { rows: [] };
            }
            state.qr_pass_token_hash = values[2];
            return { rows: [{ qr_pass_token_hash: state.qr_pass_token_hash }] };
          }
          throw new Error("Unexpected pass issuance query.");
        },
        release(error) {
          releases.push(error);
          unlockReservation?.();
          unlockReservation = null;
        },
      };
      return client;
    },
    async query(sql, values = []) {
      verificationQueryCount += 1;
      statements.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
      if (verificationFailure) throw verificationFailure;
      return values[0] === state.reservation_id
        ? { rows: [{ ...state }] }
        : { rows: [] };
    },
  };

  return pool;
}

test("reservation pass route requires guest authentication", async (t) => {
  const pool = createPassPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/reservations/${RESERVATION_ID}/pass`);

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Unauthorized" });
  assert.equal(pool.connectCount, 0);
});

test("a guest cannot receive another guest's reservation pass", async (t) => {
  const pool = createPassPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await getPass(baseUrl, RESERVATION_ID, OTHER_GUEST_ID);

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Reservation not found." });
  const lookup = pool.statements.find(({ sql }) => sql.includes("FOR UPDATE OF r, e"));
  assert.deepEqual(lookup.values, [RESERVATION_ID, OTHER_GUEST_ID]);
  assert.equal(pool.updateCount, 0);
});

test("missing and ineligible reservations cannot receive passes", async (t) => {
  const missingPool = createPassPool({ reservation: { reservation_id: OTHER_GUEST_ID } });
  const missingBaseUrl = await startTestServer(t, missingPool);
  const missing = await getPass(missingBaseUrl);
  assert.equal(missing.status, 404);

  for (const reservation of [
    { status: "cancelled" },
    { status: "completed" },
    { event_status: "cancelled" },
    { ends_at: new Date(Date.now() - 25 * 60 * 60 * 1000) },
  ]) {
    const pool = createPassPool({ reservation });
    const baseUrl = await startTestServer(t, pool);
    const response = await getPass(baseUrl);
    assert.equal(response.status, 409);
    assert.equal(pool.updateCount, 0);
  }
});

test("pass issuance stores only a hash and returns a stable safe token", async (t) => {
  const pool = createPassPool();
  const baseUrl = await startTestServer(t, pool);
  const firstResponse = await getPass(baseUrl);
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json();

  const secondResponse = await getPass(baseUrl);
  assert.equal(secondResponse.status, 200);
  const second = await secondResponse.json();
  assert.equal(first.passToken, second.passToken);
  assert.equal(first.expiresAt, second.expiresAt);
  assert.equal(
    first.expiresAt,
    new Date(
      Math.floor((EVENT_ENDS_AT.getTime() + RESERVATION_PASS_GRACE_SECONDS * 1000) / 1000) * 1000
    ).toISOString()
  );

  const payload = JSON.parse(Buffer.from(first.passToken.split(".")[1], "base64url").toString());
  assert.deepEqual(Object.keys(payload).sort(), ["aud", "exp", "iss", "purpose", "reservationId"]);
  assert.equal(payload.reservationId, RESERVATION_ID);
  assert.equal(payload.purpose, "reservation-pass");
  assert.equal(pool.state.qr_pass_token_hash, hashReservationPass(first.passToken));
  assert.match(pool.state.qr_pass_token_hash, /^[0-9a-f]{64}$/);
  assert.equal(
    pool.statements.some(({ values }) => values.includes(first.passToken)),
    false
  );
  assert.equal(pool.updateCount, 1);

  assert.deepEqual(await verifyReservationPass(pool, first.passToken), {
    reservationId: RESERVATION_ID,
  });
});

test("tampered and expired pass tokens are rejected", async () => {
  const validToken = await createReservationPassToken(RESERVATION_ID, EVENT_ENDS_AT, TEST_ENV);
  const lastCharacter = validToken.at(-1);
  const tamperedToken = `${validToken.slice(0, -1)}${lastCharacter === "a" ? "b" : "a"}`;
  const pool = createPassPool();

  await assert.rejects(verifyReservationPass(pool, tamperedToken), /invalid or unavailable/);
  const expiredToken = await createReservationPassToken(
    RESERVATION_ID,
    new Date(Date.now() - 25 * 60 * 60 * 1000),
    TEST_ENV
  );
  await assert.rejects(verifyReservationPass(pool, expiredToken), /invalid or unavailable/);
  assert.equal(pool.verificationQueryCount, 0);
});

test("verification rejects cancelled reservations and revoked hashes", async () => {
  const token = await createReservationPassToken(RESERVATION_ID, EVENT_ENDS_AT, TEST_ENV);
  const tokenHash = hashReservationPass(token);

  const cancelledPool = createPassPool({
    reservation: { status: "cancelled", qr_pass_token_hash: tokenHash },
  });
  await assert.rejects(verifyReservationPass(cancelledPool, token), /invalid or unavailable/);

  const revokedPool = createPassPool({ reservation: { qr_pass_token_hash: null } });
  await assert.rejects(verifyReservationPass(revokedPool, token), /invalid or unavailable/);
});

test("an existing mismatched pass hash is never overwritten", async (t) => {
  const existingHash = "a".repeat(64);
  const pool = createPassPool({ reservation: { qr_pass_token_hash: existingHash } });
  const baseUrl = await startTestServer(t, pool);
  const response = await getPass(baseUrl);

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "Reservation pass is unavailable." });
  assert.equal(pool.state.qr_pass_token_hash, existingHash);
  assert.equal(pool.updateCount, 0);
});

test("concurrent pass retrieval returns one stable token and writes one hash", async (t) => {
  const pool = createPassPool();
  const baseUrl = await startTestServer(t, pool);
  const [firstResponse, secondResponse] = await Promise.all([
    getPass(baseUrl),
    getPass(baseUrl),
  ]);

  assert.equal(firstResponse.status, 200);
  assert.equal(secondResponse.status, 200);
  const [first, second] = await Promise.all([
    firstResponse.json(),
    secondResponse.json(),
  ]);
  assert.equal(first.passToken, second.passToken);
  assert.equal(pool.updateCount, 1);
  assert.equal(pool.state.qr_pass_token_hash, hashReservationPass(first.passToken));
});
