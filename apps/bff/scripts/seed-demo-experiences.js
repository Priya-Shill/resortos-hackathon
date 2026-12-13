const {
  connectDatabases,
  closeDatabases,
  getPostgresPool,
} = require("../src/database");
const { assertLocalDatabaseUrls } = require("./seed-demo-loyalty");

const DEMO_EXPERIENCE_LOCK = "resortos:demo-experiences:v1";
const DATABASE_NAME = "resortos";
const DEMO_EXPERIENCES = [
  {
    name: "Oceanfront Dinner",
    category: "dining",
    capacity: 24,
    daysAhead: 1,
    startTime: "19:00",
    durationMinutes: 120,
  },
  {
    name: "Sunset Dining Experience",
    category: "dining",
    capacity: 18,
    daysAhead: 2,
    startTime: "18:30",
    durationMinutes: 150,
  },
  {
    name: "Private Poolside Cabana",
    category: "cabana",
    capacity: 4,
    daysAhead: 1,
    startTime: "10:00",
    durationMinutes: 480,
  },
  {
    name: "Evening Live Performance",
    category: "shows",
    capacity: 80,
    daysAhead: 3,
    startTime: "20:00",
    durationMinutes: 120,
  },
  {
    name: "Guided Scuba Diving",
    category: "activities",
    capacity: 8,
    daysAhead: 4,
    startTime: "09:00",
    durationMinutes: 180,
  },
  {
    name: "Sunset Sailing",
    category: "activities",
    capacity: 12,
    daysAhead: 5,
    startTime: "17:00",
    durationMinutes: 120,
  },
];

function demoSeedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function assertDemoDatabaseName(env = process.env) {
  let databaseName;
  try {
    const databaseUrl = new URL(env.POSTGRES_URL);
    if (!["postgres:", "postgresql:"].includes(databaseUrl.protocol)) {
      throw new Error("invalid protocol");
    }
    if (["host", "hostaddr", "service"].some((key) => databaseUrl.searchParams.has(key))) {
      throw new Error("database host overrides are not allowed");
    }
    databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\/+/, ""));
  } catch {
    throw demoSeedError(
      "DEMO_DATABASE_URL_INVALID",
      "Demo experience seeding requires a valid local PostgreSQL database URL."
    );
  }

  if (databaseName !== DATABASE_NAME) {
    throw demoSeedError(
      "DEMO_DATABASE_NAME_INVALID",
      "Demo experience seeding is restricted to the resortos database."
    );
  }
}

async function assertLocalDemoDatabaseConfiguration(env = process.env, resolveHost) {
  await assertLocalDatabaseUrls(env, resolveHost);
  assertDemoDatabaseName(env);
}

function hasSafeExistingEvent(event, experience) {
  return event.status === "scheduled" &&
    event.is_upcoming === true &&
    Number(event.capacity) === experience.capacity &&
    Number(event.duration_minutes) === experience.durationMinutes &&
    new Date(event.ends_at).getTime() > new Date(event.starts_at).getTime();
}

async function seedDemoExperiences(pool) {
  const client = await pool.connect();
  let transactionOpen = false;
  let discardClient = false;
  let activitiesCreated = 0;
  let activitiesRenamed = 0;
  let eventsCreated = 0;
  let eventsRescheduled = 0;
  let passesInvalidated = 0;
  let activityIds = [];
  let campaignsRenamed = 0;

  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1)::bigint)",
      [DEMO_EXPERIENCE_LOCK]
    );

    for (const experience of DEMO_EXPERIENCES) {
      const activityResult = await client.query(
        `SELECT activity_id, name, category, active
           FROM activities
          WHERE name = ANY($1::text[])
          FOR UPDATE`,
        [[experience.name, `DEMO - ${experience.name}`]]
      );
      if (activityResult.rows.length > 1) {
        throw demoSeedError(
          "DEMO_EXPERIENCE_CONFLICT",
          "A demo experience marker is duplicated."
        );
      }

      let activity = activityResult.rows[0];
      if (!activity) {
        const inserted = await client.query(
          `INSERT INTO activities (name, category, active)
           VALUES ($1, $2, true)
           RETURNING activity_id, name, category, active`,
          [experience.name, experience.category]
        );
        activity = inserted.rows[0];
        if (!activity || inserted.rowCount !== 1) {
          throw new Error("Demo activity was not inserted.");
        }
        activitiesCreated += 1;
      } else if (activity.category !== experience.category || activity.active !== true) {
        throw demoSeedError(
          "DEMO_EXPERIENCE_CONFLICT",
          "A demo experience marker has unexpected settings."
        );
      }

      if (activity.name !== experience.name) {
        const renamed = await client.query(
          "UPDATE activities SET name=$2 WHERE activity_id=$1 AND name=$3 RETURNING activity_id",
          [activity.activity_id, experience.name, activity.name]
        );
        if (renamed.rowCount !== 1) throw new Error("Demo activity could not be renamed safely.");
        activity.name = experience.name;
        activitiesRenamed += 1;
      }
      activityIds.push(activity.activity_id);

      const eventResult = await client.query(
        `SELECT event_id, starts_at, ends_at, capacity, status,
                to_char(starts_at AT TIME ZONE 'Asia/Kolkata', 'HH24:MI') AS start_time,
                EXTRACT(EPOCH FROM (ends_at - starts_at)) / 60 AS duration_minutes,
                starts_at > now() AS is_upcoming
           FROM events
          WHERE activity_id = $1
          ORDER BY event_id
          FOR UPDATE`,
        [activity.activity_id]
      );
      if (eventResult.rows.length > 1) {
        throw demoSeedError(
          "DEMO_EXPERIENCE_CONFLICT",
          "A demo experience has multiple scheduled events."
        );
      }

      const existingEvent = eventResult.rows[0];
      if (existingEvent) {
        if (!hasSafeExistingEvent(existingEvent, experience)) {
          throw demoSeedError(
            "DEMO_EXPERIENCE_CONFLICT",
            "A demo experience event has unexpected settings."
          );
        }
        if (existingEvent.start_time !== experience.startTime) {
          const updated = await client.query(
            `UPDATE events
                SET starts_at = ((starts_at AT TIME ZONE 'Asia/Kolkata')::date + $2::time) AT TIME ZONE 'Asia/Kolkata',
                    ends_at = (((starts_at AT TIME ZONE 'Asia/Kolkata')::date + $2::time)
                               + ($3::integer * interval '1 minute')) AT TIME ZONE 'Asia/Kolkata'
              WHERE event_id=$1
              RETURNING starts_at > now() AS is_upcoming`,
            [existingEvent.event_id, experience.startTime, experience.durationMinutes]
          );
          if (updated.rowCount !== 1 || updated.rows[0]?.is_upcoming !== true) {
            throw demoSeedError("DEMO_EXPERIENCE_CONFLICT", "Corrected demo event time is no longer upcoming.");
          }
          const invalidated = await client.query(
            `UPDATE reservations SET qr_pass_token_hash=NULL
              WHERE event_id=$1 AND status='confirmed' AND qr_pass_token_hash IS NOT NULL`,
            [existingEvent.event_id]
          );
          eventsRescheduled += 1;
          passesInvalidated += invalidated.rowCount;
        }
        continue;
      }

      const insertedEvent = await client.query(
        `INSERT INTO events (activity_id, starts_at, ends_at, capacity, status)
         VALUES (
           $1,
           (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') + ($2::integer * interval '1 day') + ($3::time - time '00:00')) AT TIME ZONE 'Asia/Kolkata',
           (date_trunc('day', now() AT TIME ZONE 'Asia/Kolkata') + ($2::integer * interval '1 day') + ($3::time - time '00:00') + ($4::integer * interval '1 minute')) AT TIME ZONE 'Asia/Kolkata',
           $5,
           'scheduled'
         )
         RETURNING event_id`,
        [
          activity.activity_id,
          experience.daysAhead,
          experience.startTime,
          experience.durationMinutes,
          experience.capacity,
        ]
      );
      if (!insertedEvent.rows[0] || insertedEvent.rowCount !== 1) {
        throw new Error("Demo event was not inserted.");
      }
      eventsCreated += 1;
    }

    if (activityIds.length > 0) {
      const renamedCampaigns = await client.query(
        `UPDATE campaigns
            SET name = regexp_replace(name, '^DEMO - ', '', 'i')
          WHERE activity_id = ANY($1::uuid[]) AND name ~* '^DEMO - '
          RETURNING campaign_id`,
        [activityIds]
      );
      campaignsRenamed = renamedCampaigns.rowCount;
    }

    await client.query("COMMIT");
    transactionOpen = false;
    return { activitiesCreated, activitiesRenamed, eventsCreated, eventsRescheduled, passesInvalidated, campaignsRenamed };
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
    client.release(discardClient ? new Error("Transaction rollback failed.") : undefined);
  }
}

async function main() {
  try {
    await assertLocalDemoDatabaseConfiguration();
    await connectDatabases();
    await seedDemoExperiences(getPostgresPool());
    console.log("Demo experience catalogue is ready.");
  } catch {
    console.error("Demo experience seeding failed. Check local database configuration.");
    process.exitCode = 1;
  } finally {
    try {
      await closeDatabases();
    } catch {
      console.error("Demo experience seeding failed. Check local database configuration.");
      process.exitCode = 1;
    }
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  DEMO_EXPERIENCES,
  assertDemoDatabaseName,
  assertLocalDemoDatabaseConfiguration,
  seedDemoExperiences,
};
