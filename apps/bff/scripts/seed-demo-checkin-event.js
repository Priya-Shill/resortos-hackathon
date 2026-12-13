const {
  connectDatabases,
  closeDatabases,
  getPostgresPool,
} = require("../src/database");
const { assertLocalDemoDatabaseConfiguration } = require("./seed-demo-experiences");

const DEMO_CHECKIN_LOCK = "resortos:demo-checkin-event:v1";
const DEMO_CHECKIN_EVENT_ID = "e1d86ca3-30f8-4efb-9d8a-23c1e3d2c4b5";
const DEMO_SCUBA_ACTIVITY_NAMES = [
  "DEMO - Guided Scuba Diving",
  "Guided Scuba Diving",
];

function seedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function matchesExpectedEvent(event, activityId) {
  if (
    event.event_id !== DEMO_CHECKIN_EVENT_ID ||
    event.activity_id !== activityId ||
    event.status !== "scheduled" ||
    Number(event.capacity) !== 2
  ) return false;

  const createdAt = new Date(event.created_at).getTime();
  const startsAt = new Date(event.starts_at).getTime();
  const endsAt = new Date(event.ends_at).getTime();
  return Number.isFinite(createdAt) &&
    startsAt === createdAt + 5 * 60_000 &&
    endsAt === createdAt + 65 * 60_000;
}

async function seedDemoCheckInEvent(pool) {
  const client = await pool.connect();
  let transactionOpen = false;
  let discardClient = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [DEMO_CHECKIN_LOCK]);

    const timeResult = await client.query("SELECT clock_timestamp() AS execution_time");
    const executionTime = new Date(timeResult.rows[0]?.execution_time);
    if (!Number.isFinite(executionTime.getTime())) {
      throw new Error("Database execution time is unavailable.");
    }

    const activityResult = await client.query(
      `SELECT activity_id, name, category
         FROM activities
        WHERE name = ANY($1::text[]) AND active=true
        ORDER BY activity_id
        FOR KEY SHARE`,
      [DEMO_SCUBA_ACTIVITY_NAMES]
    );
    if (activityResult.rows.length !== 1) {
      throw seedError("DEMO_CHECKIN_ACTIVITY_UNAVAILABLE", "The active demo scuba activity is unavailable or ambiguous.");
    }
    if (activityResult.rows[0].category !== "activities") {
      throw seedError("DEMO_CHECKIN_ACTIVITY_UNAVAILABLE", "The demo scuba activity has unexpected settings.");
    }
    const activityId = activityResult.rows[0].activity_id;

    const eventResult = await client.query(
      `SELECT event_id, activity_id, starts_at, ends_at, capacity, status, created_at
         FROM events
        WHERE event_id=$1
        FOR UPDATE`,
      [DEMO_CHECKIN_EVENT_ID]
    );
    const existing = eventResult.rows[0];
    if (existing) {
      if (!matchesExpectedEvent(existing, activityId)) {
        throw seedError("DEMO_CHECKIN_EVENT_CONFLICT", "The stable demo check-in event ID has unexpected details.");
      }
      await client.query("COMMIT");
      transactionOpen = false;
      return { eventId: DEMO_CHECKIN_EVENT_ID, created: false };
    }

    const inserted = await client.query(
      `INSERT INTO events
         (event_id, activity_id, starts_at, ends_at, capacity, status, created_at)
       VALUES
         ($1, $2, $3::timestamptz + interval '5 minutes',
          $3::timestamptz + interval '65 minutes', 2, 'scheduled', $3::timestamptz)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [DEMO_CHECKIN_EVENT_ID, activityId, executionTime.toISOString()]
    );
    if (inserted.rowCount !== 1 || inserted.rows[0]?.event_id !== DEMO_CHECKIN_EVENT_ID) {
      throw seedError("DEMO_CHECKIN_EVENT_CONFLICT", "The stable demo check-in event ID could not be inserted safely.");
    }

    await client.query("COMMIT");
    transactionOpen = false;
    return { eventId: DEMO_CHECKIN_EVENT_ID, created: true };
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
    client.release(discardClient ? new Error("Demo check-in event rollback failed.") : undefined);
  }
}

async function main() {
  let eventId;
  let failed = false;
  try {
    await assertLocalDemoDatabaseConfiguration();
    await connectDatabases();
    const result = await seedDemoCheckInEvent(getPostgresPool());
    eventId = result.eventId;
  } catch {
    failed = true;
  }
  try {
    await closeDatabases();
  } catch {
    failed = true;
  }

  if (failed || !eventId) {
    console.error("Demo check-in event seeding failed.");
    process.exitCode = 1;
    return;
  }
  console.log(`Demo check-in event ready. Event ID: ${eventId}`);
}

if (require.main === module) {
  main();
}

module.exports = {
  DEMO_CHECKIN_EVENT_ID,
  DEMO_SCUBA_ACTIVITY_NAMES,
  matchesExpectedEvent,
  seedDemoCheckInEvent,
};
