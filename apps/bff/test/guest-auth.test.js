const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { once } = require("node:events");
const path = require("node:path");
const test = require("node:test");
const express = require("express");
const app = require("../src/app");
const { createGuestAuthRouter } = require("../src/routes/guestAuth");
const { requireGuestAuth } = require("../src/middleware/requireGuestAuth");
const {
  hashGuestPassword,
  verifyGuestPassword,
} = require("../src/auth/passwords");
const {
  insertDemoGuest,
  isDuplicateEmailError,
  normalizeGuestArguments,
  validateProvisioningPassword,
} = require("../scripts/provision-demo-guest");
const {
  ACCESS_TOKEN_LIFETIME_SECONDS,
  createGuestAccessToken,
  getJwtConfiguration,
  verifyGuestAccessToken,
} = require("../src/auth/guestTokens");

const TEST_SECRET = "temporary-test-only-secret-with-more-than-32-bytes";
const TEST_ENV = {
  JWT_SECRET: TEST_SECRET,
  JWT_ISSUER: "resortos-test-issuer",
  JWT_AUDIENCE: "resortos-test-audience",
};
const GUEST_ID = "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1";
const OTHER_GUEST_ID = "fba5ca97-7044-4896-995e-4014f2855c0f";

Object.assign(process.env, TEST_ENV);

async function startServer(app) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    server,
    url: `http://127.0.0.1:${server.address().port}`,
  };
}

async function stopServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

async function createTestApp(dependencies = {}) {
  const app = express();
  app.use(express.json({ limit: "16kb" }));
  app.use("/api/auth/guest", createGuestAuthRouter(dependencies));
  return startServer(app);
}

async function postJson(url, body) {
  return fetch(`${url}/api/auth/guest/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function makeToken(overrides = {}) {
  const { SignJWT } = await import("jose");
  const env = { ...TEST_ENV, ...overrides.env };
  const secret = new TextEncoder().encode(env.JWT_SECRET);
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ role: "guest" })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(GUEST_ID)
    .setIssuer(overrides.issuer || env.JWT_ISSUER)
    .setAudience(overrides.audience || env.JWT_AUDIENCE)
    .setIssuedAt(now - 60)
    .setExpirationTime(overrides.expiration ?? now + 600)
    .sign(secret);
}

test("JWT configuration rejects missing and weak secrets", () => {
  assert.throws(
    () => getJwtConfiguration({}),
    /JWT configuration is missing or invalid/
  );
  assert.throws(
    () => getJwtConfiguration({ ...TEST_ENV, JWT_SECRET: "short" }),
    /JWT configuration is missing or invalid/
  );
  assert.throws(
    () => getJwtConfiguration({ ...TEST_ENV, JWT_ISSUER: " " }),
    /JWT configuration is missing or invalid/
  );
});

test("server exits safely before connecting to databases when JWT config is missing", () => {
  const env = { ...process.env };
  delete env.JWT_SECRET;
  delete env.JWT_ISSUER;
  delete env.JWT_AUDIENCE;
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, "../src/server.js")],
    { cwd: path.join(__dirname, ".."), env, encoding: "utf8", timeout: 10_000 }
  );

  assert.equal(result.status, 1);
  assert.match(result.stderr, /ResortOS BFF startup failure \(stage: JWT configuration validation, code: UNKNOWN\)/);
  assert.match(result.stderr, /JWT configuration is missing or invalid/);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /postgresql:\/\/|mongodb:\/\/|JWT_SECRET=/i);
  assert.doesNotMatch(result.stdout, /listening on port/i);
});

test("Argon2id verification accepts the matching password and rejects other inputs", async () => {
  const testPassword = "temporary-test-password-only";
  const passwordHash = await hashGuestPassword(testPassword);

  assert.match(passwordHash, /^\$argon2id\$/);
  assert.equal(await verifyGuestPassword(passwordHash, testPassword), true);
  assert.equal(await verifyGuestPassword(passwordHash, "incorrect-test-password"), false);
  assert.equal(await verifyGuestPassword(null, testPassword), false);
});

test("demo guest provisioning normalizes identity and validates the password", () => {
  assert.deepEqual(
    normalizeGuestArguments(["  Demo Guest ", "  Guest@Example.Test  "]),
    { displayName: "Demo Guest", email: "guest@example.test" }
  );
  assert.throws(() => normalizeGuestArguments(["Demo Guest"]), /Usage/);
  assert.throws(() => normalizeGuestArguments(["Guest", "not-an-email"]), /invalid/i);
  assert.throws(() => validateProvisioningPassword("short"), /12 and 1024 bytes/);
  assert.doesNotThrow(() => validateProvisioningPassword("long-enough-test-password"));
});

test("demo guest and loyalty account provisioning uses one parameterized SQL statement", async () => {
  const values = { displayName: "Demo Guest", email: "guest@example.test" };
  let capturedQuery;
  let capturedParameters;
  const fakePool = {
    async query(query, parameters) {
      capturedQuery = query;
      capturedParameters = parameters;
      return { rows: [{ guest_id: GUEST_ID }] };
    },
  };

  const guestId = await insertDemoGuest(
    values,
    "temporary-test-password-only",
    fakePool,
    async () => "test-only-hash"
  );

  assert.equal(guestId, GUEST_ID);
  assert.match(capturedQuery, /WITH inserted_guest AS/);
  assert.match(capturedQuery, /INSERT INTO guests/);
  assert.match(capturedQuery, /INSERT INTO loyalty_accounts \(guest_id\)/);
  assert.match(capturedQuery, /SELECT guest_id FROM inserted_guest/);
  assert.doesNotMatch(capturedQuery, /points_balance|tier\s*=/i);
  assert.match(capturedQuery, /VALUES \(\$1, \$2, \$3\)/);
  assert.deepEqual(capturedParameters, [
    "Demo Guest",
    "guest@example.test",
    "test-only-hash",
  ]);
  assert.equal(isDuplicateEmailError({
    code: "23505",
    constraint: "guests_email_lower_unique_idx",
  }), true);
  assert.equal(isDuplicateEmailError({ code: "23505", constraint: "other_unique_idx" }), false);
});

test("issued JWT contains guest subject, required claims, and a 30-minute expiry", async () => {
  const token = await createGuestAccessToken(GUEST_ID, TEST_ENV);
  const claims = await verifyGuestAccessToken(token.accessToken, TEST_ENV);

  assert.deepEqual(claims, { guestId: GUEST_ID });
  assert.equal(token.tokenType, "Bearer");
  assert.equal(token.expiresIn, ACCESS_TOKEN_LIFETIME_SECONDS);
  assert.equal(token.expiresIn, 1800);
  assert.ok(Number.isFinite(Date.parse(token.expiresAt)));
});

test("JWT verification rejects invalid signature, expiry, issuer, and audience", async () => {
  const invalidSignature = await createGuestAccessToken(GUEST_ID, {
    ...TEST_ENV,
    JWT_SECRET: "another-temporary-test-key-that-is-also-over-32-bytes",
  });
  const expired = await makeToken({ expiration: Math.floor(Date.now() / 1000) - 1 });
  const wrongIssuer = await makeToken({ issuer: "wrong-issuer" });
  const wrongAudience = await makeToken({ audience: "wrong-audience" });

  await assert.rejects(verifyGuestAccessToken(invalidSignature.accessToken, TEST_ENV));
  await assert.rejects(verifyGuestAccessToken(expired, TEST_ENV));
  await assert.rejects(verifyGuestAccessToken(wrongIssuer, TEST_ENV));
  await assert.rejects(verifyGuestAccessToken(wrongAudience, TEST_ENV));
});

test("middleware derives guest identity only from a verified token", async () => {
  const token = await createGuestAccessToken(GUEST_ID, TEST_ENV);
  const middleware = requireGuestAuth();
  const request = {
    body: { guestId: OTHER_GUEST_ID },
    query: { guestId: OTHER_GUEST_ID },
    get: () => `Bearer ${token.accessToken}`,
  };
  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  let nextCalled = false;

  await middleware(request, response, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.deepEqual(request.auth, { guestId: GUEST_ID });
});

test("middleware rejects absent, malformed, and invalid bearer tokens", async () => {
  const middleware = requireGuestAuth();

  for (const authorization of [undefined, "Basic abc", "Bearer", "Bearer invalid.token"]) {
    const request = { get: () => authorization };
    const response = {
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.body = body;
        return this;
      },
    };

    await middleware(request, response, () => assert.fail("next must not run"));
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.body, { error: "Unauthorized" });
  }
});

test("login rejects malformed input without querying guests", async (context) => {
  let lookupCount = 0;
  const running = await createTestApp({
    findGuestByEmail: async () => {
      lookupCount += 1;
      return null;
    },
    checkPassword: async () => false,
  });
  context.after(() => stopServer(running.server));

  const response = await postJson(running.url, { email: 42, password: "secret" });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Invalid login request." });
  assert.equal(lookupCount, 0);
});

test("app keeps health public and mounts the guest login route", async (context) => {
  const running = await startServer(app);
  context.after(() => stopServer(running.server));

  const healthResponse = await fetch(`${running.url}/api/health`);
  assert.equal(healthResponse.status, 200);
  assert.deepEqual(await healthResponse.json(), {
    service: "ResortOS BFF",
    status: "ok",
  });

  const loginResponse = await postJson(running.url, { email: 42, password: "test" });
  assert.equal(loginResponse.status, 400);
});

test("unknown email and incorrect password return identical generic failures", async (context) => {
  const seenEmails = [];
  const running = await createTestApp({
    findGuestByEmail: async (email) => {
      seenEmails.push(email);
      return email === "known@example.test"
        ? { guest_id: GUEST_ID, password_hash: "stored-hash" }
        : null;
    },
    checkPassword: async () => false,
  });
  context.after(() => stopServer(running.server));

  const wrongPassword = await postJson(running.url, {
    email: "  KNOWN@example.test ",
    password: "wrong-password",
  });
  const unknownEmail = await postJson(running.url, {
    email: "unknown@example.test",
    password: "wrong-password",
  });

  assert.equal(wrongPassword.status, 401);
  assert.equal(unknownEmail.status, 401);
  assert.deepEqual(await wrongPassword.json(), { error: "Invalid email or password." });
  assert.deepEqual(await unknownEmail.json(), { error: "Invalid email or password." });
  assert.deepEqual(seenEmails, ["known@example.test", "unknown@example.test"]);
});

test("successful login signs the database guest identity and ignores request guest IDs", async (context) => {
  const running = await createTestApp({
    findGuestByEmail: async () => ({ guest_id: GUEST_ID, password_hash: "stored-hash" }),
    checkPassword: async () => true,
  });
  context.after(() => stopServer(running.server));

  const response = await fetch(`${running.url}/api/auth/guest/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "guest@example.test",
      password: "correct-password",
      guestId: OTHER_GUEST_ID,
    }),
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.expiresIn, 1800);
  assert.equal((await verifyGuestAccessToken(body.accessToken, TEST_ENV)).guestId, GUEST_ID);
  assert.equal(Object.hasOwn(body, "password_hash"), false);
});

test("login endpoint rate-limits repeated attempts", async (context) => {
  const running = await createTestApp({
    findGuestByEmail: async () => null,
    checkPassword: async () => false,
  });
  context.after(() => stopServer(running.server));

  const statuses = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const response = await postJson(running.url, {
      email: "unknown@example.test",
      password: "wrong-password",
    });
    statuses.push(response.status);
    await response.arrayBuffer();
  }

  assert.deepEqual(statuses, [401, 401, 401, 401, 401, 429]);
});
