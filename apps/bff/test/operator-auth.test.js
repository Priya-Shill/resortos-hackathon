const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { createOperatorAuthRouter } = require("../src/routes/operatorAuth");
const { createOperatorCampaignRouter } = require("../src/routes/campaigns");
const { createGuestAccessToken, createOperatorAccessToken, verifyGuestAccessToken, verifyOperatorAccessToken } = require("../src/auth/guestTokens");
const { requireOperatorAuth } = require("../src/middleware/requireOperatorAuth");

const TEST_ENV = {
  JWT_SECRET: "operator-route-tests-secret-with-more-than-32-bytes",
  JWT_ISSUER: "resortos-operator-tests",
  JWT_AUDIENCE: "resortos-api-tests",
};
const OPERATOR_ID = "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1";
const GUEST_ID = "fba5ca97-7044-4896-995e-4014f2855c0f";

Object.assign(process.env, TEST_ENV);

async function start(t, dependencies = {}) {
  const app = express();
  app.use(express.json());
  app.use("/api/auth/operator", createOperatorAuthRouter(dependencies));
  app.use("/api/operator", requireOperatorAuth(), createOperatorCampaignRouter({
    getPool: () => ({ query: async () => ({ rows: [] }) }),
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

test("guest JWT cannot access an operator route; operator JWT can", async (t) => {
  const base = await start(t);
  const guest = await createGuestAccessToken(GUEST_ID, TEST_ENV);
  await assert.rejects(verifyOperatorAccessToken(guest.accessToken, TEST_ENV));
  const rejected = await fetch(`${base}/api/operator/campaigns`, {
    headers: { authorization: `Bearer ${guest.accessToken}` },
  });
  assert.equal(rejected.status, 401);

  const operator = await createOperatorAccessToken(OPERATOR_ID, TEST_ENV);
  await assert.rejects(verifyGuestAccessToken(operator.accessToken, TEST_ENV));
  const accepted = await fetch(`${base}/api/operator/campaigns`, {
    headers: { authorization: `Bearer ${operator.accessToken}` },
  });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { campaigns: [] });
});

test("operator login checks stored password and issues operator-scoped JWT", async (t) => {
  let capturedSql;
  let capturedValues;
  const base = await start(t, {
    getPool: () => ({
      query: async (sql, values) => {
        capturedSql = sql;
        capturedValues = values;
        return { rows: [{ operator_id: OPERATOR_ID, password_hash: "argon-hash" }] };
      },
    }),
    checkPassword: async (hash, password) => hash === "argon-hash" && password === "test-password",
  });
  const response = await fetch(`${base}/api/auth/operator/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: " Operator@Example.Test ", password: "test-password" }),
  });
  assert.equal(response.status, 200);
  assert.match(capturedSql, /lower\(email\)/);
  assert.deepEqual(capturedValues, ["operator@example.test"]);
  const token = await response.json();
  assert.deepEqual(await verifyOperatorAccessToken(token.accessToken, TEST_ENV), { operatorId: OPERATOR_ID });
});

test("operator login uses one generic error for unknown and incorrect credentials", async (t) => {
  const base = await start(t, {
    getPool: () => ({ query: async () => ({ rows: [] }) }),
    checkPassword: async () => false,
  });
  const response = await fetch(`${base}/api/auth/operator/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: "operator@example.test", password: "incorrect" }),
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Invalid email or password." });
});
