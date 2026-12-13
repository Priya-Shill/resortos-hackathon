const assert = require("node:assert/strict");
const test = require("node:test");
const {
  DEMO_EXPERIENCES,
  assertDemoDatabaseName,
  assertLocalDemoDatabaseConfiguration,
  seedDemoExperiences,
} = require("../scripts/seed-demo-experiences");

function createSeedPool({
  activities = [],
  events = [],
  campaigns = [],
  reservations = [],
  failEventInsertAt = 0,
} = {}) {
  const state = { activities: structuredClone(activities), events: structuredClone(events),
    campaigns: structuredClone(campaigns), reservations: structuredClone(reservations) };
  const calls = [];
  const releases = [];
  let snapshot = null;
  let eventInsertCount = 0;
  let generatedId = 1;

  const client = {
    async query(sql, values = []) {
      const normalizedSql = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: normalizedSql, values });
      if (normalizedSql === "BEGIN") {
        snapshot = structuredClone(state);
        return { rows: [] };
      }
      if (normalizedSql === "COMMIT") {
        snapshot = null;
        return { rows: [] };
      }
      if (normalizedSql === "ROLLBACK") {
        Object.assign(state, snapshot);
        snapshot = null;
        return { rows: [] };
      }
      if (normalizedSql.includes("pg_advisory_xact_lock")) return { rows: [] };
      if (normalizedSql.includes("FROM activities")) {
        return {
          rows: state.activities.filter((activity) => values[0].includes(activity.name)),
        };
      }
      if (normalizedSql.startsWith("UPDATE activities")) {
        const activity = state.activities.find(({ activity_id, name }) => activity_id === values[0] && name === values[2]);
        if (!activity) return { rowCount: 0, rows: [] };
        activity.name = values[1];
        return { rowCount: 1, rows: [{ activity_id: activity.activity_id }] };
      }
      if (normalizedSql.startsWith("INSERT INTO activities")) {
        const activity = {
          activity_id: `activity-${generatedId++}`,
          name: values[0],
          category: values[1],
          active: true,
        };
        state.activities.push(activity);
        return { rowCount: 1, rows: [{ ...activity }] };
      }
      if (normalizedSql.includes("FROM events")) {
        return {
          rows: state.events
            .filter((event) => event.activity_id === values[0])
            .map((event) => ({
              ...event,
              is_upcoming: new Date(event.starts_at).getTime() > Date.now(),
            })),
        };
      }
      if (normalizedSql.startsWith("UPDATE events")) {
        const event = state.events.find(({ event_id }) => event_id === values[0]);
        if (!event) return { rowCount: 0, rows: [] };
        const parts = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
        }).formatToParts(new Date(event.starts_at));
        const dateParts = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
        const [hour, minute] = values[1].split(":").map(Number);
        const startsAt = Date.UTC(Number(dateParts.year), Number(dateParts.month) - 1,
          Number(dateParts.day), hour, minute) - 330 * 60_000;
        event.starts_at = new Date(startsAt).toISOString();
        event.ends_at = new Date(startsAt + Number(values[2]) * 60_000).toISOString();
        event.start_time = values[1];
        return { rowCount: 1, rows: [{ is_upcoming: true }] };
      }
      if (normalizedSql.startsWith("UPDATE reservations")) {
        const matches = state.reservations.filter((reservation) => reservation.event_id === values[0] &&
          reservation.status === "confirmed" && reservation.qr_pass_token_hash);
        matches.forEach((reservation) => { reservation.qr_pass_token_hash = null; });
        return { rowCount: matches.length, rows: [] };
      }
      if (normalizedSql.startsWith("UPDATE campaigns")) {
        const activityIds = values[0];
        const matches = state.campaigns.filter((campaign) => activityIds.includes(campaign.activity_id) && /^DEMO - /i.test(campaign.name));
        matches.forEach((campaign) => { campaign.name = campaign.name.replace(/^DEMO - /i, ""); });
        return { rowCount: matches.length, rows: matches.map(({ campaign_id }) => ({ campaign_id })) };
      }
      if (normalizedSql.startsWith("INSERT INTO events")) {
        eventInsertCount += 1;
        if (eventInsertCount === failEventInsertAt) {
          throw new Error("simulated event insert failure");
        }
        const [activityId, daysAhead, startTime, durationMinutes, capacity] = values;
        const eventDay = new Date();
        eventDay.setUTCHours(0, 0, 0, 0);
        eventDay.setUTCDate(eventDay.getUTCDate() + daysAhead);
        const [hours, minutes] = startTime.split(":").map(Number);
        const startsAt = new Date(Date.UTC(eventDay.getUTCFullYear(), eventDay.getUTCMonth(), eventDay.getUTCDate(), hours, minutes) - 330 * 60_000);
        const endsAt = new Date(startsAt.getTime() + durationMinutes * 60_000);
        const event = {
          event_id: `event-${generatedId++}`,
          activity_id: activityId,
          starts_at: startsAt.toISOString(),
          ends_at: endsAt.toISOString(),
          capacity,
          status: "scheduled",
          start_time: startTime,
          duration_minutes: String(durationMinutes),
        };
        state.events.push(event);
        return { rowCount: 1, rows: [{ event_id: event.event_id }] };
      }
      throw new Error("Unexpected demo experience seed query.");
    },
    release(error) {
      releases.push(error);
    },
  };

  return {
    state,
    calls,
    releases,
    async connect() {
      return client;
    },
  };
}

test("demo experience seeder creates six active experiences with future scheduled events", async () => {
  const pool = createSeedPool();

  assert.deepEqual(await seedDemoExperiences(pool), {
    activitiesCreated: 6,
    activitiesRenamed: 0,
    eventsCreated: 6,
    eventsRescheduled: 0,
    passesInvalidated: 0,
    campaignsRenamed: 0,
  });
  assert.equal(pool.state.activities.length, 6);
  assert.equal(pool.state.events.length, 6);
  assert.deepEqual(pool.state.activities.map(({ category }) => category), [
    "dining",
    "dining",
    "cabana",
    "shows",
    "activities",
    "activities",
  ]);
  assert.ok(pool.state.activities.every((activity) => activity.active));
  assert.deepEqual(pool.state.activities.map(({ name }) => name), DEMO_EXPERIENCES.map(({ name }) => name));
  assert.ok(pool.state.events.every((event) => event.status === "scheduled"));
  assert.ok(pool.state.events.every((event) => new Date(event.starts_at).getTime() > Date.now()));
  assert.equal(new Set(pool.state.events.map((event) => event.capacity)).size, 6);
  assert.deepEqual(pool.calls.slice(0, 2).map(({ sql }) => sql), [
    "BEGIN",
    "SELECT pg_advisory_xact_lock(hashtext($1)::bigint)",
  ]);
  const eventInsert = pool.calls.find(({ sql }) => sql.startsWith("INSERT INTO events"));
  assert.match(eventInsert.sql, /date_trunc\('day', now\(\) AT TIME ZONE 'Asia\/Kolkata'\)/);
  assert.match(eventInsert.sql, /AT TIME ZONE 'Asia\/Kolkata'/);
  assert.match(eventInsert.sql, /VALUES \(\s*\$1,/);
  assert.equal(eventInsert.values.length, 5);
  assert.equal(pool.calls.at(-1).sql, "COMMIT");
  assert.equal(pool.releases.length, 1);
});

test("re-running the demo experience seeder does not duplicate activities or events", async () => {
  const pool = createSeedPool();

  assert.deepEqual(await seedDemoExperiences(pool), {
    activitiesCreated: 6,
    activitiesRenamed: 0,
    eventsCreated: 6,
    eventsRescheduled: 0,
    passesInvalidated: 0,
    campaignsRenamed: 0,
  });
  assert.deepEqual(await seedDemoExperiences(pool), {
    activitiesCreated: 0,
    activitiesRenamed: 0,
    eventsCreated: 0,
    eventsRescheduled: 0,
    passesInvalidated: 0,
    campaignsRenamed: 0,
  });

  assert.equal(pool.state.activities.length, 6);
  assert.equal(pool.state.events.length, 6);
  assert.equal(pool.calls.filter(({ sql }) => sql.startsWith("INSERT INTO activities")).length, 6);
  assert.equal(pool.calls.filter(({ sql }) => sql.startsWith("INSERT INTO events")).length, 6);
});

test("unexpected demo marker data aborts without changing existing records", async () => {
  const existingActivity = {
    activity_id: "existing-demo-activity",
    name: `DEMO - ${DEMO_EXPERIENCES[0].name}`,
    category: "shows",
    active: true,
  };
  const pool = createSeedPool({ activities: [existingActivity] });

  await assert.rejects(
    seedDemoExperiences(pool),
    (error) => error.code === "DEMO_EXPERIENCE_CONFLICT"
  );

  assert.deepEqual(pool.state.activities, [existingActivity]);
  assert.deepEqual(pool.state.events, []);
  assert.equal(pool.calls.at(-1).sql, "ROLLBACK");
  assert.equal(pool.calls.some(({ sql }) => sql === "COMMIT"), false);
});

test("seeder renames legacy demo rows, corrects resort-local event time, and invalidates old passes", async () => {
  const experience = DEMO_EXPERIENCES[2];
  const activity = { activity_id: "existing-activity", name: `DEMO - ${experience.name}`,
    category: experience.category, active: true };
  const start = new Date(Date.now() + 48 * 60 * 60 * 1000);
  const event = { event_id: "existing-event", activity_id: activity.activity_id,
    starts_at: start.toISOString(), ends_at: new Date(start.getTime() + experience.durationMinutes * 60_000).toISOString(),
    capacity: experience.capacity, status: "scheduled", start_time: "15:30",
    duration_minutes: String(experience.durationMinutes) };
  const reservation = { event_id: event.event_id, status: "confirmed", qr_pass_token_hash: "old-pass-hash" };
  const campaign = { campaign_id: "campaign-1", activity_id: activity.activity_id, name: "DEMO - Cabana Visit Bonus" };
  const pool = createSeedPool({ activities: [activity], events: [event], campaigns: [campaign], reservations: [reservation] });

  const result = await seedDemoExperiences(pool);

  assert.equal(result.activitiesRenamed, 1);
  assert.equal(result.eventsRescheduled, 1);
  assert.equal(result.passesInvalidated, 1);
  assert.equal(result.campaignsRenamed, 1);
  assert.equal(pool.state.activities[0].name, experience.name);
  assert.equal(pool.state.events[0].start_time, experience.startTime);
  assert.equal(pool.state.reservations[0].qr_pass_token_hash, null);
  assert.equal(pool.state.campaigns[0].name, "Cabana Visit Bonus");
});

test("unexpected settings on an existing demo event abort without rewriting it", async () => {
  const experience = DEMO_EXPERIENCES[0];
  const existingActivity = {
    activity_id: "existing-demo-activity",
    name: experience.name,
    category: experience.category,
    active: true,
  };
  const existingEvent = {
    event_id: "existing-demo-event",
    activity_id: existingActivity.activity_id,
    starts_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    ends_at: new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString(),
    capacity: 999,
    status: "scheduled",
    start_time: experience.startTime,
    duration_minutes: String(experience.durationMinutes),
  };
  const pool = createSeedPool({ activities: [existingActivity], events: [existingEvent] });

  await assert.rejects(
    seedDemoExperiences(pool),
    (error) => error.code === "DEMO_EXPERIENCE_CONFLICT"
  );

  assert.deepEqual(pool.state.activities, [existingActivity]);
  assert.deepEqual(pool.state.events, [existingEvent]);
  assert.equal(pool.calls.some(({ sql }) => sql.startsWith("UPDATE") || sql.startsWith("DELETE")), false);
  assert.equal(pool.calls.at(-1).sql, "ROLLBACK");
});

test("a failure partway through event creation rolls back all fixture inserts", async () => {
  const pool = createSeedPool({ failEventInsertAt: 3 });

  await assert.rejects(seedDemoExperiences(pool), /simulated event insert failure/);

  assert.deepEqual(pool.state.activities, []);
  assert.deepEqual(pool.state.events, []);
  assert.equal(pool.calls.at(-1).sql, "ROLLBACK");
  assert.equal(pool.calls.some(({ sql }) => sql === "COMMIT"), false);
  assert.equal(pool.releases.length, 1);
});

test("local database guard requires loopback hosts and database name resortos", async () => {
  const env = {
    POSTGRES_URL: "postgresql://localhost/resortos",
    MONGODB_URL: "mongodb://127.0.0.1/resortos",
  };
  await assertLocalDemoDatabaseConfiguration(env, async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  assert.doesNotThrow(() => assertDemoDatabaseName(env));
  assert.throws(
    () => assertDemoDatabaseName({ ...env, POSTGRES_URL: "postgresql://localhost/other" }),
    (error) => error.code === "DEMO_DATABASE_NAME_INVALID"
  );
  assert.throws(
    () => assertDemoDatabaseName({
      ...env,
      POSTGRES_URL: "postgresql://localhost/resortos?host=remote.example",
    }),
    (error) => error.code === "DEMO_DATABASE_URL_INVALID"
  );
  await assert.rejects(
    assertLocalDemoDatabaseConfiguration(env, async () => [
      { address: "192.0.2.20", family: 4 },
    ]),
    (error) => error.code === "NON_LOOPBACK_DATABASE_HOST"
  );
});
