const { randomUUID } = require("node:crypto");
const { Pool } = require("pg");
const { createGuestAccessToken } = require("../src/auth/guestTokens");
const { assertLocalDatabaseUrls } = require("./seed-demo-loyalty");

const BASE_URL = "http://localhost:3000";
const checks = {
  "Database URLs resolve only to loopback addresses": false,
  "PostgreSQL connection targets resortos": false,
  "Temporary reservation fixtures created": false,
  "BFF experience collection returns HTTP 200": false,
  "BFF event detail returns HTTP 200": false,
  "BFF event ID matches the temporary event": false,
  "BFF activity ID matches the temporary activity": false,
  "BFF event capacity is one": false,
  "BFF remaining availability is one": false,
  "Concurrent requests return one HTTP 201 and one HTTP 409": false,
  "PostgreSQL confirms one reservation for one guest": false,
  "PostgreSQL confirms confirmed party size totals one": false,
  "Temporary fixtures cleaned up": false,
};

function createFixtureIds() {
  const guestIds = [randomUUID(), randomUUID()];
  const idempotencyKeys = [randomUUID(), randomUUID()];
  if (new Set(idempotencyKeys).size !== idempotencyKeys.length) {
    throw new Error("Could not generate distinct test request keys.");
  }

  return {
    activityId: randomUUID(),
    eventId: randomUUID(),
    guestIds,
    idempotencyKeys,
    emails: [],
    createdActivityIds: [],
    createdEventIds: [],
    createdGuestIds: [],
  };
}

async function fetchJson(path, options = {}) {
  try {
    const response = await fetch(`${BASE_URL}${path}`, {
      ...options,
      redirect: "error",
      signal: options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
        : AbortSignal.timeout(15_000),
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      // Response contents are never written to output.
    }
    return { status: response.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

async function createFixtures(pool, fixtures, startsAt) {
  const client = await pool.connect();
  let transactionOpen = false;
  let discardClient = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    const activity = await client.query(
      `INSERT INTO activities (activity_id, name, category, active)
       VALUES ($1, $2, $3, true)
       RETURNING activity_id`,
      [fixtures.activityId, "Temporary reservation concurrency test", "test"]
    );
    fixtures.createdActivityIds.push(activity.rows[0].activity_id);

    for (const [index, guestId] of fixtures.guestIds.entries()) {
      const email = `reservation-concurrency-${guestId}@example.test`;
      const guest = await client.query(
        `INSERT INTO guests (guest_id, display_name, email)
         VALUES ($1, $2, $3)
         RETURNING guest_id`,
        [guestId, `Temporary Reservation Test Guest ${index + 1}`, email]
      );
      fixtures.emails.push(email);
      fixtures.createdGuestIds.push(guest.rows[0].guest_id);
    }

    const event = await client.query(
      `INSERT INTO events
         (event_id, activity_id, starts_at, ends_at, capacity, status)
       VALUES ($1, $2, $3, $4, 1, 'scheduled')
       RETURNING event_id`,
      [
        fixtures.eventId,
        fixtures.activityId,
        startsAt,
        new Date(startsAt.getTime() + 60 * 60 * 1000),
      ]
    );
    fixtures.createdEventIds.push(event.rows[0].event_id);

    await client.query("COMMIT");
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch {
        discardClient = true;
      }
    }
    throw error;
  } finally {
    client.release(discardClient ? new Error("Fixture setup rollback failed.") : undefined);
  }
}

async function verifyFinalState(pool, fixtures) {
  const result = await pool.query(
    `SELECT COUNT(*)::integer AS reservation_count,
            COUNT(*) FILTER (WHERE status = 'confirmed')::integer AS confirmed_count,
            COALESCE(
              SUM(party_size) FILTER (WHERE status = 'confirmed'),
              0
            )::bigint AS confirmed_party_size,
            COUNT(*) FILTER (
              WHERE (guest_id = $2 AND idempotency_key = $3)
                 OR (guest_id = $4 AND idempotency_key = $5)
            )::integer AS test_reservation_count,
            COUNT(*) FILTER (
              WHERE status = 'confirmed'
                AND ((guest_id = $2 AND idempotency_key = $3)
                  OR (guest_id = $4 AND idempotency_key = $5))
            )::integer AS confirmed_test_reservation_count
       FROM reservations
      WHERE event_id = $1`,
    [
      fixtures.eventId,
      fixtures.guestIds[0],
      fixtures.idempotencyKeys[0],
      fixtures.guestIds[1],
      fixtures.idempotencyKeys[1],
    ]
  );
  const state = result.rows[0];
  checks["PostgreSQL confirms one reservation for one guest"] =
    state.reservation_count === 1 &&
    state.confirmed_count === 1 &&
    state.test_reservation_count === 1 &&
    state.confirmed_test_reservation_count === 1;
  checks["PostgreSQL confirms confirmed party size totals one"] =
    state.confirmed_party_size === "1";
}

async function cleanupFixtures(pool, fixtures) {
  const client = await pool.connect();
  let transactionOpen = false;
  let discardClient = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    if (fixtures.createdEventIds.length > 0) {
      const unrelatedReservations = await client.query(
        `SELECT COUNT(*)::integer AS count
           FROM reservations
          WHERE event_id = ANY($1::uuid[])
            AND NOT (
              (guest_id = $2 AND idempotency_key = $3)
              OR (guest_id = $4 AND idempotency_key = $5)
            )`,
        [
          fixtures.createdEventIds,
          fixtures.guestIds[0],
          fixtures.idempotencyKeys[0],
          fixtures.guestIds[1],
          fixtures.idempotencyKeys[1],
        ]
      );
      if (unrelatedReservations.rows[0]?.count !== 0) {
        throw new Error("Unrelated reservations exist for the temporary event.");
      }

      await client.query(
        `DELETE FROM reservations
          WHERE event_id = ANY($1::uuid[])
            AND (
              (guest_id = $2 AND idempotency_key = $3)
              OR (guest_id = $4 AND idempotency_key = $5)
            )`,
        [
          fixtures.createdEventIds,
          fixtures.guestIds[0],
          fixtures.idempotencyKeys[0],
          fixtures.guestIds[1],
          fixtures.idempotencyKeys[1],
        ]
      );
      await client.query(
        "DELETE FROM events WHERE event_id = ANY($1::uuid[])",
        [fixtures.createdEventIds]
      );
    }
    if (fixtures.createdActivityIds.length > 0) {
      await client.query(
        "DELETE FROM activities WHERE activity_id = ANY($1::uuid[])",
        [fixtures.createdActivityIds]
      );
    }
    if (fixtures.createdGuestIds.length > 0) {
      await client.query(
        "DELETE FROM guests WHERE guest_id = ANY($1::uuid[])",
        [fixtures.createdGuestIds]
      );
    }

    await client.query("COMMIT");
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch {
        discardClient = true;
      }
    }
    throw error;
  } finally {
    client.release(discardClient ? new Error("Fixture cleanup rollback failed.") : undefined);
  }
}

async function run() {
  let pool = null;
  let fixtures = null;
  let requestsAttempted = false;
  let interrupted = false;
  let collectionStatus = "NOT REACHED";
  let detailStatus = "NOT REACHED";
  const controller = new AbortController();
  const onSignal = () => {
    interrupted = true;
    controller.abort();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    await assertLocalDatabaseUrls(process.env);
    checks["Database URLs resolve only to loopback addresses"] = true;

    pool = new Pool({
      connectionString: process.env.POSTGRES_URL,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 15_000,
    });
    const database = await pool.query("SELECT current_database() AS database_name");
    checks["PostgreSQL connection targets resortos"] =
      database.rows[0]?.database_name === "resortos";
    if (!checks["PostgreSQL connection targets resortos"]) {
      throw new Error("Unexpected database.");
    }

    fixtures = createFixtureIds();
    const startsAt = new Date(Date.now() + 60 * 60 * 1000);
    await createFixtures(pool, fixtures, startsAt);
    checks["Temporary reservation fixtures created"] = true;

    const [guestOneToken, guestTwoToken] = await Promise.all(
      fixtures.guestIds.map((guestId) => createGuestAccessToken(guestId))
    );

    const collectionPreflight = await fetchJson("/api/experiences", {
      headers: { authorization: `Bearer ${guestOneToken.accessToken}` },
    });
    collectionStatus = collectionPreflight.status === 0
      ? "NETWORK/REDIRECT FAILURE"
      : String(collectionPreflight.status);
    checks["BFF experience collection returns HTTP 200"] =
      collectionPreflight.status === 200;

    if (collectionPreflight.status === 200) {
      const detailPreflight = await fetchJson(`/api/experiences/${fixtures.eventId}`, {
        headers: { authorization: `Bearer ${guestOneToken.accessToken}` },
      });
      detailStatus = detailPreflight.status === 0
        ? "NETWORK/REDIRECT FAILURE"
        : String(detailPreflight.status);
      const visibleEvent = detailPreflight.body?.experience;
      checks["BFF event detail returns HTTP 200"] = detailPreflight.status === 200;
      checks["BFF event ID matches the temporary event"] =
        detailPreflight.status === 200 && visibleEvent?.eventId === fixtures.eventId;
      checks["BFF activity ID matches the temporary activity"] =
        detailPreflight.status === 200 && visibleEvent?.activityId === fixtures.activityId;
      checks["BFF event capacity is one"] =
        detailPreflight.status === 200 && visibleEvent?.capacity === 1;
      checks["BFF remaining availability is one"] =
        detailPreflight.status === 200 && visibleEvent?.remainingAvailability === 1;
    }

    const bffPreflightPassed =
      checks["BFF experience collection returns HTTP 200"] &&
      checks["BFF event detail returns HTTP 200"] &&
      checks["BFF event ID matches the temporary event"] &&
      checks["BFF activity ID matches the temporary activity"] &&
      checks["BFF event capacity is one"] &&
      checks["BFF remaining availability is one"];
    if (interrupted || !bffPreflightPassed) throw new Error("BFF preflight failed.");
    requestsAttempted = true;
    const [first, second] = await Promise.all([
      fetchJson("/api/reservations", {
        method: "POST",
        headers: {
          authorization: `Bearer ${guestOneToken.accessToken}`,
          "content-type": "application/json",
          "Idempotency-Key": fixtures.idempotencyKeys[0],
        },
        body: JSON.stringify({ eventId: fixtures.eventId, partySize: 1 }),
        signal: controller.signal,
      }),
      fetchJson("/api/reservations", {
        method: "POST",
        headers: {
          authorization: `Bearer ${guestTwoToken.accessToken}`,
          "content-type": "application/json",
          "Idempotency-Key": fixtures.idempotencyKeys[1],
        },
        body: JSON.stringify({ eventId: fixtures.eventId, partySize: 1 }),
        signal: controller.signal,
      }),
    ]);
    checks["Concurrent requests return one HTTP 201 and one HTTP 409"] =
      [first.status, second.status].sort((left, right) => left - right).join(",") === "201,409";
  } catch {
    // Output is limited to the fixed PASS/FAIL checks below.
  } finally {
    if (requestsAttempted && pool && fixtures) {
      try {
        await verifyFinalState(pool, fixtures);
      } catch {
        // Keep database state checks as FAIL without exposing query details.
      }
    }

    if (pool && fixtures) {
      try {
        await cleanupFixtures(pool, fixtures);
        checks["Temporary fixtures cleaned up"] = true;
      } catch {
        checks["Temporary fixtures cleaned up"] = false;
      }
    } else {
      checks["Temporary fixtures cleaned up"] = true;
    }

    if (pool) {
      try {
        await pool.end();
      } catch {
        checks["Temporary fixtures cleaned up"] = false;
      }
    }

    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    console.log(`BFF collection preflight HTTP status: ${collectionStatus}`);
    console.log(`BFF event detail preflight HTTP status: ${detailStatus}`);
    for (const [name, passed] of Object.entries(checks)) {
      console.log(`${name}: ${passed ? "PASS" : "FAIL"}`);
    }
    if (interrupted || Object.values(checks).some((passed) => !passed)) {
      process.exitCode = 1;
    }
  }
}

if (require.main === module) {
  run();
}

module.exports = { cleanupFixtures };
