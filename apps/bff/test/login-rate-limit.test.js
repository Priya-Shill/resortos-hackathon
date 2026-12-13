const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { createGuestAuthRouter } = require("../src/routes/guestAuth");
const { createOperatorAuthRouter } = require("../src/routes/operatorAuth");

const GUEST_ID = "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1";
const OPERATOR_ID = "fba5ca97-7044-4896-995e-4014f2855c0f";

function setEnvironment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

async function startAuthApp(t) {
  const app = express();
  app.use(express.json());
  app.use("/api/auth/guest", createGuestAuthRouter({
    findGuestByEmail: async () => ({ guest_id: GUEST_ID, password_hash: "test-hash" }),
    checkPassword: async () => true,
    issueToken: async () => ({ accessToken: "guest-test-token", tokenType: "Bearer", expiresIn: 1800 }),
  }));
  app.use("/api/auth/operator", createOperatorAuthRouter({
    getPool: () => ({ query: async () => ({ rows: [{ operator_id: OPERATOR_ID, password_hash: "test-hash" }] }) }),
    checkPassword: async () => true,
    issueToken: async () => ({ accessToken: "operator-test-token", tokenType: "Bearer", expiresIn: 1800 }),
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

async function login(base, role) {
  return fetch(`${base}/api/auth/${role}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: `${role}@example.test`, password: "valid-test-password" }),
  });
}

async function statuses(base, role) {
  const result = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await login(base, role);
    result.push(response.status);
    await response.arrayBuffer();
  }
  return result;
}

test("repeated guest logins are allowed only with explicit development configuration", async (t) => {
  setEnvironment(t, { NODE_ENV: "development", RESORTOS_DISABLE_LOGIN_RATE_LIMIT: "true" });
  const base = await startAuthApp(t);
  assert.deepEqual(await statuses(base, "guest"), [200, 200, 200, 200, 200, 200]);
});

test("repeated operator logins are allowed only with explicit development configuration", async (t) => {
  setEnvironment(t, { NODE_ENV: "development", RESORTOS_DISABLE_LOGIN_RATE_LIMIT: "true" });
  const base = await startAuthApp(t);
  assert.deepEqual(await statuses(base, "operator"), [200, 200, 200, 200, 200, 200]);
});

test("production keeps the five-attempt login limit for guest and operator", async (t) => {
  setEnvironment(t, { NODE_ENV: "production", RESORTOS_DISABLE_LOGIN_RATE_LIMIT: "false" });
  const base = await startAuthApp(t);
  const expected = [200, 200, 200, 200, 200, 429];
  assert.deepEqual(await statuses(base, "guest"), expected);
  assert.deepEqual(await statuses(base, "operator"), expected);
});

test("production ignores an attempted development bypass for both login routes", async (t) => {
  setEnvironment(t, { NODE_ENV: "production", RESORTOS_DISABLE_LOGIN_RATE_LIMIT: "true" });
  const base = await startAuthApp(t);
  const expected = [200, 200, 200, 200, 200, 429];
  assert.deepEqual(await statuses(base, "guest"), expected);
  assert.deepEqual(await statuses(base, "operator"), expected);
});
