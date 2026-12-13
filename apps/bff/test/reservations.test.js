const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { createGuestAccessToken } = require("../src/auth/guestTokens");
const { requireGuestAuth } = require("../src/middleware/requireGuestAuth");
const { createReservationsRouter } = require("../src/routes/reservations");

const TEST_ENV = {
  JWT_SECRET: "reservations-tests-only-secret-with-more-than-32-bytes",
  JWT_ISSUER: "resortos-reservations-test-issuer",
  JWT_AUDIENCE: "resortos-reservations-test-audience",
};
const GUEST_ID = "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1";
const BODY_GUEST_ID = "fba5ca97-7044-4896-995e-4014f2855c0f";
const EVENT_ID = "e8d79963-139e-46eb-97e8-968f22c488d6";
const ACTIVITY_ID = "c437f56c-3bcc-477b-9075-c58fbad58ba9";
const RESERVATION_ID = "97081718-9b0c-4d4e-a89c-a78acba52242";
const IDEMPOTENCY_KEY = "reservation-test-key-123";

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

async function authHeaders() {
  const token = await createGuestAccessToken(GUEST_ID, TEST_ENV);
  return { authorization: `Bearer ${token.accessToken}` };
}

function createBookingPool({
  event = { event_id: EVENT_ID, activity_id: ACTIVITY_ID, capacity: 10 },
  bookedPartySize = "6",
  failAt = null,
  rollbackFails = false,
  uniqueConstraint = null,
} = {}) {
  const statements = [];
  const releases = [];
  const client = {
    async query(sql, values = []) {
      const normalizedSql = sql.replace(/\s+/g, " ").trim();
      statements.push({ sql: normalizedSql, values });

      if (sql === "BEGIN" || sql === "COMMIT") return { rows: [] };
      if (sql === "ROLLBACK") {
        if (rollbackFails) throw new Error("rollback failure");
        return { rows: [] };
      }
      if (sql.includes("FROM events AS e")) {
        if (failAt === "event") throw new Error("event query failure");
        return { rows: event ? [event] : [] };
      }
      if (sql.includes("FROM reservations")) {
        if (failAt === "occupancy") throw new Error("occupancy query failure");
        return { rows: [{ booked_party_size: bookedPartySize }] };
      }
      if (sql.includes("INSERT INTO reservations")) {
        if (uniqueConstraint) {
          const error = new Error("unique violation");
          error.code = "23505";
          error.constraint = uniqueConstraint;
          throw error;
        }
        if (failAt === "insert") throw new Error("insert failure");
        return {
          rows: [{
            reservation_id: RESERVATION_ID,
            event_id: EVENT_ID,
            activity_id: ACTIVITY_ID,
            party_size: 2,
            status: "confirmed",
            created_at: new Date("2030-05-01T12:00:00.000Z"),
          }],
        };
      }
      throw new Error("Unexpected reservation query.");
    },
    release(error) {
      releases.push(error);
    },
  };

  return {
    statements,
    releases,
    async connect() {
      return client;
    },
    async query() {
      throw new Error("Expected a checked-out client.");
    },
  };
}

function createHistoryPool(rows = [], error = null) {
  const calls = [];
  return {
    calls,
    async query(sql, values = []) {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
      if (error) throw error;
      return { rows };
    },
    async connect() {
      throw new Error("Unexpected reservation transaction connection.");
    },
  };
}

function reservationHistoryRow(overrides = {}) {
  return {
    reservation_id: RESERVATION_ID,
    event_id: EVENT_ID,
    activity_id: ACTIVITY_ID,
    experience_name: "Sunset scuba dive",
    experience_category: "activities",
    starts_at: new Date("2030-06-01T18:00:00.000Z"),
    ends_at: new Date("2030-06-01T20:00:00.000Z"),
    party_size: 2,
    status: "confirmed",
    created_at: new Date("2030-05-01T12:00:00.000Z"),
    ...overrides,
  };
}

async function postReservation(
  baseUrl,
  body,
  { headers = {}, withAuth = true, omitIdempotencyKey = false } = {}
) {
  return fetch(`${baseUrl}/api/reservations`, {
    method: "POST",
    headers: {
      ...(withAuth ? await authHeaders() : {}),
      ...(omitIdempotencyKey
        ? {}
        : {
            "Idempotency-Key": headers["Idempotency-Key"] ?? IDEMPOTENCY_KEY,
          }),
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function getReservations(baseUrl, search = "", { withAuth = true } = {}) {
  return fetch(`${baseUrl}/api/reservations${search}`, {
    headers: withAuth ? await authHeaders() : {},
  });
}

test("reservation history requires guest authentication", async (t) => {
  const pool = createHistoryPool([reservationHistoryRow()]);
  const baseUrl = await startTestServer(t, pool);
  const response = await getReservations(baseUrl, "", { withAuth: false });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Unauthorized" });
  assert.equal(pool.calls.length, 0);
});

test("reservation history is scoped to the JWT guest and ignores guestId query parameters", async (t) => {
  const pool = createHistoryPool([reservationHistoryRow()]);
  const baseUrl = await startTestServer(t, pool);
  const response = await getReservations(baseUrl, `?guestId=${BODY_GUEST_ID}`);

  assert.equal(response.status, 200);
  assert.deepEqual(pool.calls[0].values, [GUEST_ID, 20, 0]);
  assert.match(pool.calls[0].sql, /WHERE r\.guest_id = \$1/);
  assert.match(pool.calls[0].sql, /JOIN events AS e/);
  assert.match(pool.calls[0].sql, /JOIN activities AS a/);
  assert.match(
    pool.calls[0].sql,
    /ORDER BY e\.starts_at DESC, r\.created_at DESC, r\.reservation_id DESC/
  );
  assert.doesNotMatch(pool.calls[0].sql, /guestId/i);
  assert.doesNotMatch(pool.calls[0].sql, /idempotency_key|qr_pass_token_hash/i);
});

test("reservation history maps multiple rows and includes every reservation status", async (t) => {
  const pool = createHistoryPool([
    reservationHistoryRow(),
    reservationHistoryRow({ reservation_id: "38e22266-a221-4780-a466-1ff6dd9fdc0f", status: "completed" }),
    reservationHistoryRow({ reservation_id: "c04e7341-eaeb-42ae-911a-0f915789bd0d", status: "cancelled" }),
    reservationHistoryRow({ reservation_id: "9ce9365a-11d9-450b-9ca2-efc33d4bf64b", status: "no_show" }),
  ]);
  const baseUrl = await startTestServer(t, pool);
  const response = await getReservations(baseUrl);

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.reservations.map(({ status }) => status), [
    "confirmed", "completed", "cancelled", "no_show",
  ]);
  assert.deepEqual(body.reservations[0], {
    reservationId: RESERVATION_ID,
    eventId: EVENT_ID,
    activityId: ACTIVITY_ID,
    experienceName: "Sunset scuba dive",
    experienceCategory: "activities",
    startsAt: "2030-06-01T18:00:00.000Z",
    endsAt: "2030-06-01T20:00:00.000Z",
    partySize: 2,
    status: "confirmed",
    createdAt: "2030-05-01T12:00:00.000Z",
  });
  assert.deepEqual(Object.keys(body.reservations[0]), [
    "reservationId",
    "eventId",
    "activityId",
    "experienceName",
    "experienceCategory",
    "startsAt",
    "endsAt",
    "partySize",
    "status",
    "createdAt",
  ]);
  assert.equal(Object.hasOwn(body.reservations[0], "guestId"), false);
  assert.equal(Object.hasOwn(body.reservations[0], "idempotencyKey"), false);
  assert.equal(Object.hasOwn(body.reservations[0], "qrPassTokenHash"), false);
  assert.equal(Object.hasOwn(body.reservations[0], "reservation_id"), false);
});

test("reservation history pagination uses defaults and accepts the configured maximum", async (t) => {
  const pool = createHistoryPool([]);
  const baseUrl = await startTestServer(t, pool);

  const defaults = await getReservations(baseUrl);
  assert.equal(defaults.status, 200);
  assert.deepEqual(pool.calls[0].values, [GUEST_ID, 20, 0]);
  assert.deepEqual(await defaults.json(), { reservations: [], limit: 20, offset: 0 });

  const maximum = await getReservations(baseUrl, "?limit=50&offset=4");
  assert.equal(maximum.status, 200);
  assert.deepEqual(pool.calls[1].values, [GUEST_ID, 50, 4]);
});

test("invalid reservation pagination is rejected without querying", async (t) => {
  const pool = createHistoryPool([]);
  const baseUrl = await startTestServer(t, pool);
  const invalidQueries = [
    "?limit=0",
    "?limit=51",
    "?limit=-1",
    "?limit=1.5",
    "?limit=abc",
    "?offset=-1",
    "?offset=100001",
    "?offset=1.5",
    "?offset=0&offset=1",
    "?limit=2&limit=3",
  ];

  for (const query of invalidQueries) {
    const response = await getReservations(baseUrl, query);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Invalid reservation pagination." });
  }
  assert.equal(pool.calls.length, 0);
});

test("reservation history returns an empty list when the guest has no reservations", async (t) => {
  const pool = createHistoryPool([]);
  const baseUrl = await startTestServer(t, pool);
  const response = await getReservations(baseUrl);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reservations: [], limit: 20, offset: 0 });
});

test("reservation history database errors return a safe response", async (t) => {
  const pool = createHistoryPool([], new Error("private database failure"));
  const baseUrl = await startTestServer(t, pool);
  const response = await getReservations(baseUrl);

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: "Reservation history is temporarily unavailable.",
  });
});

test("reservation creation requires guest authentication", async (t) => {
  const pool = createBookingPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(
    baseUrl,
    { eventId: EVENT_ID, partySize: 2 },
    { withAuth: false }
  );

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Unauthorized" });
  assert.equal(pool.statements.length, 0);
  assert.equal(pool.releases.length, 0);
});

test("invalid event IDs are rejected before connecting to the database", async (t) => {
  const pool = createBookingPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(baseUrl, { eventId: "not-a-uuid", partySize: 2 });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Invalid reservation request." });
  assert.equal(pool.statements.length, 0);
});

test("missing or invalid party sizes are rejected before connecting", async (t) => {
  const pool = createBookingPool();
  const baseUrl = await startTestServer(t, pool);
  const bodies = [
    { eventId: EVENT_ID },
    { eventId: EVENT_ID, partySize: 0 },
    { eventId: EVENT_ID, partySize: -1 },
    { eventId: EVENT_ID, partySize: 1.5 },
    { eventId: EVENT_ID, partySize: "2" },
    { eventId: EVENT_ID, partySize: 2_147_483_648 },
  ];

  for (const body of bodies) {
    const response = await postReservation(baseUrl, body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Invalid reservation request." });
  }
  assert.equal(pool.statements.length, 0);
});

test("missing idempotency key is rejected before connecting", async (t) => {
  const pool = createBookingPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(baseUrl, { eventId: EVENT_ID, partySize: 2 }, {
    omitIdempotencyKey: true,
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Invalid reservation request." });
  assert.equal(pool.statements.length, 0);
});

test("request-supplied guest identity is rejected", async (t) => {
  const pool = createBookingPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(baseUrl, {
    eventId: EVENT_ID,
    partySize: 2,
    guestId: BODY_GUEST_ID,
  });

  // Client-supplied identity is an unsupported field and rejected.
  assert.equal(response.status, 400);
  assert.equal(pool.statements.length, 0);
});

test("successful booking uses the verified JWT identity rather than request data", async (t) => {
  const pool = createBookingPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(baseUrl, {
    eventId: EVENT_ID,
    partySize: 2,
  });

  assert.equal(response.status, 201);
  const body = await response.json();
  assert.deepEqual(body, {
    reservationId: RESERVATION_ID,
    eventId: EVENT_ID,
    activityId: ACTIVITY_ID,
    partySize: 2,
    status: "confirmed",
    createdAt: "2030-05-01T12:00:00.000Z",
  });
  const insert = pool.statements.find(({ sql }) => sql.startsWith("INSERT INTO reservations"));
  assert.deepEqual(insert.values, [GUEST_ID, EVENT_ID, ACTIVITY_ID, 2, IDEMPOTENCY_KEY]);
  assert.equal(Object.hasOwn(body, "guestId"), false);
  assert.equal(pool.statements.at(-1).sql, "COMMIT");
  assert.equal(pool.releases.length, 1);
  assert.equal(pool.releases[0], undefined);
});

test("inactive, cancelled, past, and missing events are safely unavailable", async (t) => {
  const pool = createBookingPool({ event: null });
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(baseUrl, { eventId: EVENT_ID, partySize: 2 });

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Experience is unavailable." });
  const eventLookup = pool.statements.find(({ sql }) => sql.includes("FROM events AS e"));
  assert.match(eventLookup.sql, /a\.active = true/);
  assert.match(eventLookup.sql, /e\.status = 'scheduled'/);
  assert.match(eventLookup.sql, /e\.starts_at > now\(\)/);
  assert.match(eventLookup.sql, /FOR UPDATE OF e/);
  assert.equal(pool.statements.some(({ sql }) => sql.includes("FROM reservations")), false);
});

test("insufficient remaining capacity rolls back without inserting", async (t) => {
  const pool = createBookingPool({ bookedPartySize: "9" });
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(baseUrl, { eventId: EVENT_ID, partySize: 2 });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "Not enough availability for this party size." });
  assert.match(pool.statements[2].sql, /SUM\(party_size\)/);
  assert.match(pool.statements[2].sql, /status = 'confirmed'/);
  assert.equal(pool.statements.at(-1).sql, "ROLLBACK");
  assert.equal(pool.statements.some(({ sql }) => sql.startsWith("INSERT INTO reservations")), false);
  assert.equal(pool.releases.length, 1);
});

test("duplicate idempotency keys return 409 and roll back", async (t) => {
  const pool = createBookingPool({ uniqueConstraint: "reservations_idempotency_key_key" });
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(baseUrl, { eventId: EVENT_ID, partySize: 2 });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "A reservation already exists for this request." });
  assert.equal(pool.statements.at(-1).sql, "ROLLBACK");
  assert.equal(pool.releases.length, 1);
});

test("existing guest/event reservations return 409 and roll back", async (t) => {
  const pool = createBookingPool({ uniqueConstraint: "reservations_guest_id_event_id_key" });
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(baseUrl, { eventId: EVENT_ID, partySize: 2 });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "A reservation already exists for this request." });
  assert.equal(pool.statements.at(-1).sql, "ROLLBACK");
  assert.equal(pool.releases.length, 1);
});

test("database failures roll back and release the checked-out client safely", async (t) => {
  const pool = createBookingPool({ failAt: "insert" });
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(baseUrl, { eventId: EVENT_ID, partySize: 2 });

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: "Reservation is temporarily unavailable." });
  assert.equal(pool.statements.at(-1).sql, "ROLLBACK");
  assert.equal(pool.releases.length, 1);
  assert.equal(pool.releases[0], undefined);
});

test("failed rollback discards the checked-out client", async (t) => {
  const pool = createBookingPool({ failAt: "insert", rollbackFails: true });
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(baseUrl, { eventId: EVENT_ID, partySize: 2 });

  assert.equal(response.status, 500);
  assert.equal(pool.statements.at(-1).sql, "ROLLBACK");
  assert.equal(pool.releases.length, 1);
  assert.ok(pool.releases[0] instanceof Error);
});

test("event lock precedes capacity calculation and reservation insertion", async (t) => {
  const pool = createBookingPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await postReservation(baseUrl, { eventId: EVENT_ID, partySize: 2 });
  assert.equal(response.status, 201);

  const sql = pool.statements.map(({ sql }) => sql);
  assert.equal(sql[0], "BEGIN");
  assert.match(sql[1], /FOR UPDATE OF e$/);
  assert.match(sql[2], /SUM\(party_size\)/);
  assert.match(sql[3], /^INSERT INTO reservations/);
  assert.equal(sql[4], "COMMIT");
});
