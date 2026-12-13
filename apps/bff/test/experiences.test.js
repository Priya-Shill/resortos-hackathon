const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { createGuestAccessToken } = require("../src/auth/guestTokens");
const { requireGuestAuth } = require("../src/middleware/requireGuestAuth");
const { createExperiencesRouter } = require("../src/routes/experiences");

const TEST_ENV = {
  JWT_SECRET: "experiences-tests-only-secret-with-more-than-32-bytes",
  JWT_ISSUER: "resortos-experiences-test-issuer",
  JWT_AUDIENCE: "resortos-experiences-test-audience",
};
const GUEST_ID = "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1";
const EVENT_ID = "e8d79963-139e-46eb-97e8-968f22c488d6";
const ACTIVITY_ID = "c437f56c-3bcc-477b-9075-c58fbad58ba9";

Object.assign(process.env, TEST_ENV);

async function startTestServer(t, pool) {
  const app = express();
  app.use(
    "/api/experiences",
    requireGuestAuth(),
    createExperiencesRouter({ getPool: () => pool })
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

function createPool(rows = []) {
  const calls = [];
  return {
    calls,
    async query(sql, values) {
      calls.push({ sql, values });
      return { rows };
    },
  };
}

function experienceRow(overrides = {}) {
  return {
    event_id: EVENT_ID,
    activity_id: ACTIVITY_ID,
    name: "Sunset scuba dive",
    category: "activities",
    description: null,
    starts_at: new Date("2030-06-01T18:00:00.000Z"),
    ends_at: new Date("2030-06-01T20:00:00.000Z"),
    capacity: 10,
    remaining_availability: 2,
    ...overrides,
  };
}

test("experience listing requires guest authentication", async (t) => {
  const pool = createPool([experienceRow()]);
  const baseUrl = await startTestServer(t, pool);
  const responses = await Promise.all([
    fetch(`${baseUrl}/api/experiences`),
    fetch(`${baseUrl}/api/experiences/${EVENT_ID}`),
  ]);

  for (const response of responses) {
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "Unauthorized" });
  }
  assert.equal(pool.calls.length, 0);
});

test("experience listing returns upcoming active scheduled events and sums confirmed party sizes", async (t) => {
  // The database result represents capacity 10 less confirmed parties of 3 and 5.
  const pool = createPool([experienceRow({ remaining_availability: 2 })]);
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/experiences`, {
    headers: await authHeaders(),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    experiences: [{
      eventId: EVENT_ID,
      activityId: ACTIVITY_ID,
      name: "Sunset scuba dive",
      category: "activities",
      description: null,
      startsAt: "2030-06-01T18:00:00.000Z",
      endsAt: "2030-06-01T20:00:00.000Z",
      capacity: 10,
      remainingAvailability: 2,
    }],
  });

  const query = pool.calls[0];
  assert.deepEqual(query.values, [null, null]);
  assert.match(query.sql, /a\.active = true/);
  assert.match(query.sql, /e\.status = 'scheduled'/);
  assert.match(query.sql, /e\.starts_at > now\(\)/);
  assert.match(query.sql, /SUM\(r\.party_size\)/);
  assert.match(query.sql, /r\.status = 'confirmed'/);
  assert.match(query.sql, /GREATEST\(/);
  assert.match(query.sql, /HAVING[\s\S]*> 0/);
  assert.doesNotMatch(query.sql, /COUNT\s*\(/i);
});

test("experience listing applies an optional parameterized category filter", async (t) => {
  const pool = createPool([experienceRow({ category: "dining" })]);
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/experiences?category=dining`, {
    headers: await authHeaders(),
  });

  assert.equal(response.status, 200);
  assert.equal((await response.json()).experiences[0].category, "dining");
  assert.deepEqual(pool.calls[0].values, ["dining", null]);
  assert.match(pool.calls[0].sql, /a\.category = \$1/);
});

test("invalid experience category is rejected without querying", async (t) => {
  const pool = createPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/experiences?category=` , {
    headers: await authHeaders(),
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Invalid experience category." });
  assert.equal(pool.calls.length, 0);
});

test("full events are not listed and availability cannot be negative", async (t) => {
  const pool = createPool([]);
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/experiences`, {
    headers: await authHeaders(),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { experiences: [] });
  assert.match(pool.calls[0].sql, /GREATEST\([\s\S]*,\s*0\)/);
  assert.match(pool.calls[0].sql, /HAVING[\s\S]*> 0/);
});

test("event detail returns the available experience using a parameterized ID", async (t) => {
  const pool = createPool([experienceRow()]);
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/experiences/${EVENT_ID}`, {
    headers: await authHeaders(),
  });

  assert.equal(response.status, 200);
  assert.equal((await response.json()).experience.eventId, EVENT_ID);
  assert.deepEqual(pool.calls[0].values, [null, EVENT_ID]);
  assert.match(pool.calls[0].sql, /e\.event_id = \$2/);
});

test("missing, past, cancelled, inactive, or full events return 404 from detail", async (t) => {
  const pool = createPool([]);
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/experiences/${EVENT_ID}`, {
    headers: await authHeaders(),
  });

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Experience not found." });
});

test("invalid event IDs are rejected without querying", async (t) => {
  const pool = createPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/experiences/not-a-uuid`, {
    headers: await authHeaders(),
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Invalid event ID." });
  assert.equal(pool.calls.length, 0);
});
