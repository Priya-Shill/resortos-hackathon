const assert = require("node:assert/strict");
const test = require("node:test");
const { cleanupFixtures } = require("../scripts/reservation-capacity-concurrency-e2e");

const EVENT_ID = "e8d79963-139e-46eb-97e8-968f22c488d6";
const ACTIVITY_ID = "c437f56c-3bcc-477b-9075-c58fbad58ba9";
const GUEST_IDS = [
  "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1",
  "fba5ca97-7044-4896-995e-4014f2855c0f",
];
const IDEMPOTENCY_KEYS = ["test-key-one", "test-key-two"];

function createFixtures() {
  return {
    eventId: EVENT_ID,
    guestIds: GUEST_IDS,
    idempotencyKeys: IDEMPOTENCY_KEYS,
    createdEventIds: [EVENT_ID],
    createdActivityIds: [ACTIVITY_ID],
    createdGuestIds: GUEST_IDS,
  };
}

function createPool({ unrelatedCount = 0 } = {}) {
  const statements = [];
  const releases = [];
  const client = {
    async query(sql, values = []) {
      const normalizedSql = sql.replace(/\s+/g, " ").trim();
      statements.push({ sql: normalizedSql, values });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [] };
      }
      if (sql.includes("SELECT COUNT(*)::integer AS count")) {
        return { rows: [{ count: unrelatedCount }] };
      }
      if (sql.startsWith("DELETE FROM")) return { rows: [], rowCount: 0 };
      throw new Error("Unexpected cleanup query.");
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
  };
}

test("cleanup deletes only reservations matching the test event and guest/key pairs", async () => {
  const pool = createPool();
  await cleanupFixtures(pool, createFixtures());

  const reservationGuard = pool.statements[1];
  const reservationDelete = pool.statements[2];
  assert.match(reservationGuard.sql, /event_id = ANY\(\$1::uuid\[\]\)/);
  assert.match(reservationGuard.sql, /guest_id = \$2 AND idempotency_key = \$3/);
  assert.match(reservationGuard.sql, /guest_id = \$4 AND idempotency_key = \$5/);
  assert.match(reservationDelete.sql, /^DELETE FROM reservations/);
  assert.deepEqual(reservationDelete.values, [
    [EVENT_ID], GUEST_IDS[0], IDEMPOTENCY_KEYS[0], GUEST_IDS[1], IDEMPOTENCY_KEYS[1],
  ]);

  assert.match(pool.statements[3].sql, /^DELETE FROM events/);
  assert.deepEqual(pool.statements[3].values, [[EVENT_ID]]);
  assert.match(pool.statements[4].sql, /^DELETE FROM activities/);
  assert.deepEqual(pool.statements[4].values, [[ACTIVITY_ID]]);
  assert.match(pool.statements[5].sql, /^DELETE FROM guests/);
  assert.deepEqual(pool.statements[5].values, [GUEST_IDS]);
  assert.equal(pool.statements[6].sql, "COMMIT");
  assert.equal(pool.releases.length, 1);
  assert.equal(pool.releases[0], undefined);
});

test("cleanup rolls back and deletes nothing when an unrelated event reservation exists", async () => {
  const pool = createPool({ unrelatedCount: 1 });

  await assert.rejects(
    cleanupFixtures(pool, createFixtures()),
    /Unrelated reservations exist for the temporary event\./
  );

  assert.deepEqual(
    pool.statements.map(({ sql }) => sql),
    [
      "BEGIN",
      "SELECT COUNT(*)::integer AS count FROM reservations WHERE event_id = ANY($1::uuid[]) AND NOT ( (guest_id = $2 AND idempotency_key = $3) OR (guest_id = $4 AND idempotency_key = $5) )",
      "ROLLBACK",
    ]
  );
  assert.equal(pool.statements.some(({ sql }) => sql.startsWith("DELETE FROM")), false);
  assert.equal(pool.releases.length, 1);
});
