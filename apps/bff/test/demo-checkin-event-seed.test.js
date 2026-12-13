const assert = require("node:assert/strict");
const test = require("node:test");
const {
  DEMO_CHECKIN_EVENT_ID,
  seedDemoCheckInEvent,
} = require("../scripts/seed-demo-checkin-event");

const ACTIVITY_ID = "c437f56c-3bcc-477b-9075-c58fbad58ba9";
const START_OFFSET_MS = 5 * 60_000;
const END_OFFSET_MS = 65 * 60_000;

function makeEvent(activityId, createdAt, overrides = {}) {
  const createdAtDate = new Date(createdAt);
  return {
    event_id: DEMO_CHECKIN_EVENT_ID,
    activity_id: activityId,
    starts_at: new Date(createdAtDate.getTime() + START_OFFSET_MS),
    ends_at: new Date(createdAtDate.getTime() + END_OFFSET_MS),
    capacity: 2,
    status: "scheduled",
    created_at: createdAtDate,
    ...overrides,
  };
}

function createPool({ event = null, activityRows = null, times = [new Date("2026-12-13T10:00:00.000Z")] } = {}) {
  const state = { event: event ? structuredClone(event) : null };
  const calls = [];
  const releases = [];
  let timeIndex = 0;
  let snapshot;
  const client = {
    async query(sql, values = []) {
      const query = sql.replace(/\s+/g, " ").trim();
      calls.push({ query, values });
      if (query === "BEGIN") { snapshot = structuredClone(state); return { rows: [] }; }
      if (query === "COMMIT") { snapshot = null; return { rows: [] }; }
      if (query === "ROLLBACK") { Object.assign(state, snapshot); snapshot = null; return { rows: [] }; }
      if (query.includes("pg_advisory_xact_lock")) return { rows: [] };
      if (query.includes("clock_timestamp()")) {
        const time = times[Math.min(timeIndex++, times.length - 1)];
        return { rows: [{ execution_time: time }] };
      }
      if (query.includes("FROM activities")) {
        return { rows: activityRows ?? [{ activity_id: ACTIVITY_ID, name: "Guided Scuba Diving", category: "activities" }] };
      }
      if (query.includes("FROM events")) return { rows: state.event ? [{ ...state.event }] : [] };
      if (query.startsWith("INSERT INTO events")) {
        if (state.event) return { rowCount: 0, rows: [] };
        state.event = makeEvent(values[1], values[2]);
        return { rowCount: 1, rows: [{ event_id: values[0] }] };
      }
      throw new Error(`Unexpected SQL in test: ${query}`);
    },
    release(error) { releases.push(error); },
  };
  return {
    state,
    calls,
    releases,
    async connect() { return client; },
  };
}

test("inserts one scheduled two-place scuba event five and sixty-five minutes from execution", async () => {
  const executedAt = new Date("2026-12-13T10:00:00.000Z");
  const pool = createPool({ times: [executedAt] });

  const result = await seedDemoCheckInEvent(pool);

  assert.deepEqual(result, { eventId: DEMO_CHECKIN_EVENT_ID, created: true });
  assert.equal(pool.state.event.event_id, DEMO_CHECKIN_EVENT_ID);
  assert.equal(pool.state.event.activity_id, ACTIVITY_ID);
  assert.equal(pool.state.event.capacity, 2);
  assert.equal(pool.state.event.status, "scheduled");
  assert.equal(pool.state.event.starts_at.getTime(), executedAt.getTime() + START_OFFSET_MS);
  assert.equal(pool.state.event.ends_at.getTime(), executedAt.getTime() + END_OFFSET_MS);
  assert.equal(pool.calls[0].query, "BEGIN");
  assert.ok(pool.calls.some(({ query }) => query.includes("pg_advisory_xact_lock")));
  assert.match(pool.calls.find(({ query }) => query.includes("FROM activities")).query, /active=true/);
  assert.ok(pool.calls.some(({ query }) => query.startsWith("INSERT INTO events")));
  assert.equal(pool.calls.at(-1).query, "COMMIT");
  assert.equal(pool.releases.length, 1);
});

test("rerun accepts the exact stable event without inserting or changing it", async () => {
  const executedAt = new Date("2026-12-13T10:00:00.000Z");
  const pool = createPool({ times: [executedAt, new Date(executedAt.getTime() + 60 * 60_000)] });

  const first = await seedDemoCheckInEvent(pool);
  const existingBeforeRerun = structuredClone(pool.state.event);
  const second = await seedDemoCheckInEvent(pool);

  assert.deepEqual(first, { eventId: DEMO_CHECKIN_EVENT_ID, created: true });
  assert.deepEqual(second, { eventId: DEMO_CHECKIN_EVENT_ID, created: false });
  assert.equal(pool.calls.filter(({ query }) => query.startsWith("INSERT INTO events")).length, 1);
  assert.deepEqual(pool.state.event, existingBeforeRerun);
  assert.equal(pool.releases.length, 2);
});

test("a mismatched event under the stable UUID aborts without updating it", async () => {
  const createdAt = new Date("2026-12-13T10:00:00.000Z");
  const original = makeEvent(ACTIVITY_ID, createdAt, { capacity: 3 });
  const pool = createPool({ event: original });

  await assert.rejects(seedDemoCheckInEvent(pool), (error) => error.code === "DEMO_CHECKIN_EVENT_CONFLICT");

  assert.deepEqual(pool.state.event, original);
  assert.equal(pool.calls.some(({ query }) => query.startsWith("UPDATE") || query.startsWith("DELETE")), false);
  assert.equal(pool.calls.some(({ query }) => query.startsWith("INSERT INTO events")), false);
  assert.equal(pool.calls.at(-1).query, "ROLLBACK");
  assert.equal(pool.releases.length, 1);
});
