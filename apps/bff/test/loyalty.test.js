const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { createGuestAccessToken } = require("../src/auth/guestTokens");
const { requireGuestAuth } = require("../src/middleware/requireGuestAuth");
const { createLoyaltyRouter } = require("../src/routes/loyalty");
const { createRewardsRouter } = require("../src/routes/rewards");

const TEST_ENV = {
  JWT_SECRET: "loyalty-tests-only-secret-with-more-than-32-bytes",
  JWT_ISSUER: "resortos-loyalty-test-issuer",
  JWT_AUDIENCE: "resortos-loyalty-test-audience",
};
const GUEST_ID = "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1";
const OTHER_GUEST_ID = "fba5ca97-7044-4896-995e-4014f2855c0f";
const ACCOUNT_ID = "c437f56c-3bcc-477b-9075-c58fbad58ba9";
const REWARD_ID = "e8d79963-139e-46eb-97e8-968f22c488d6";
const REDEMPTION_ID = "97081718-9b0c-4d4e-a89c-a78acba52242";

Object.assign(process.env, TEST_ENV);

async function startTestServer(t, pool) {
  const app = express();
  app.use(express.json({ limit: "16kb" }));
  app.use(
    "/api/loyalty",
    requireGuestAuth(),
    createLoyaltyRouter({ getPool: () => pool })
  );
  app.use(
    "/api/rewards",
    requireGuestAuth(),
    createRewardsRouter({ getPool: () => pool })
  );

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  }));

  return `http://127.0.0.1:${server.address().port}`;
}

async function authHeaders(overrides = {}) {
  const token = await createGuestAccessToken(GUEST_ID, { ...TEST_ENV, ...overrides });
  return { authorization: `Bearer ${token.accessToken}` };
}

function createReadPool() {
  const calls = [];
  return {
    calls,
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.includes("JOIN loyalty_transactions")) {
        return {
          rows: [{
            transaction_id: "38e22266-a221-4780-a466-1ff6dd9fdc0f",
            transaction_type: "earn",
            points_delta: "125",
            redemption_id: null,
            campaign_claim_id: null,
            created_at: new Date("2026-01-02T03:04:05.000Z"),
          }],
        };
      }
      if (sql.includes("FROM loyalty_accounts")) {
        return { rows: [{ tier: "gold", points_balance: "14250" }] };
      }
      if (sql.includes("FROM rewards")) {
        return {
          rows: [{ reward_id: REWARD_ID, name: "Poolside lunch", points_cost: "5000" }],
        };
      }
      throw new Error("Unexpected read query.");
    },
    async connect() {
      throw new Error("Unexpected transaction connection.");
    },
  };
}

function createRedemptionPool({
  balance = "90",
  cost = "30",
  duplicate = false,
  alreadyUsedKey = false,
  rewardActive = true,
} = {}) {
  const statements = [];
  const releases = [];
  const client = {
    async query(sql, values = []) {
      statements.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [] };
      }
      if (sql.includes("FROM redemptions")) {
        return { rows: alreadyUsedKey ? [{ redemption_id: REDEMPTION_ID }] : [] };
      }
      if (sql.includes("FROM rewards")) {
        return {
          rows: rewardActive ? [{ reward_id: REWARD_ID, points_cost: cost }] : [],
        };
      }
      if (sql.includes("FROM loyalty_accounts")) {
        return { rows: [{ account_id: ACCOUNT_ID, points_balance: balance }] };
      }
      if (sql.includes("UPDATE loyalty_accounts")) {
        return { rows: [{ points_balance: String(BigInt(balance) - BigInt(cost)) }] };
      }
      if (sql.includes("INSERT INTO redemptions")) {
        if (duplicate) {
          const error = new Error("duplicate key");
          error.code = "23505";
          error.constraint = "redemptions_idempotency_key_key";
          throw error;
        }
        return {
          rows: [{ redemption_id: REDEMPTION_ID, created_at: new Date("2026-02-03T04:05:06.000Z") }],
        };
      }
      if (sql.includes("INSERT INTO loyalty_transactions")) return { rows: [] };
      throw new Error("Unexpected transaction query.");
    },
    release(error) {
      releases.push(error);
    },
  };

  return {
    statements,
    releases,
    async query() {
      throw new Error("Unexpected pool-level query.");
    },
    async connect() {
      return client;
    },
  };
}

test("authenticated account and transaction reads use the token guest and stable bounded pagination", async (t) => {
  const pool = createReadPool();
  const baseUrl = await startTestServer(t, pool);
  const headers = await authHeaders();

  const accountResponse = await fetch(
    `${baseUrl}/api/loyalty/account?guestId=${OTHER_GUEST_ID}`,
    { headers }
  );
  assert.equal(accountResponse.status, 200);
  assert.deepEqual(await accountResponse.json(), {
    tier: "gold",
    pointsBalance: "14250",
  });
  assert.deepEqual(pool.calls[0].values, [GUEST_ID]);

  const transactionsResponse = await fetch(
    `${baseUrl}/api/loyalty/transactions?limit=2&offset=1`,
    { headers }
  );
  assert.equal(transactionsResponse.status, 200);
  assert.deepEqual(await transactionsResponse.json(), {
    transactions: [{
      transactionId: "38e22266-a221-4780-a466-1ff6dd9fdc0f",
      transactionType: "earn",
      pointsDelta: "125",
      redemptionId: null,
      campaignClaimId: null,
      createdAt: "2026-01-02T03:04:05.000Z",
    }],
    limit: 2,
    offset: 1,
  });
  assert.deepEqual(pool.calls[1].values, [GUEST_ID, 2, 1]);
  assert.match(
    pool.calls[1].sql,
    /ORDER BY transaction\.created_at DESC, transaction\.transaction_id DESC/
  );
});

test("transaction pagination rejects out-of-bounds values without querying", async (t) => {
  const pool = createReadPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/loyalty/transactions?limit=101&offset=-1`, {
    headers: await authHeaders(),
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Invalid transaction pagination." });
  assert.equal(pool.calls.length, 0);
});

test("rewards listing returns the active database catalog", async (t) => {
  const pool = createReadPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/rewards`, {
    headers: await authHeaders(),
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    rewards: [{ rewardId: REWARD_ID, name: "Poolside lunch", pointsCost: "5000" }],
  });
  assert.match(pool.calls[0].sql, /WHERE active = true/);
});

test("all loyalty and rewards endpoints reject unauthenticated requests", async (t) => {
  const pool = createReadPool();
  const baseUrl = await startTestServer(t, pool);
  const requests = [
    fetch(`${baseUrl}/api/loyalty/account`),
    fetch(`${baseUrl}/api/loyalty/transactions`),
    fetch(`${baseUrl}/api/rewards`),
    fetch(`${baseUrl}/api/loyalty/redemptions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rewardId: REWARD_ID }),
    }),
  ];
  const responses = await Promise.all(requests);

  for (const response of responses) {
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "Unauthorized" });
  }
  assert.equal(pool.calls.length, 0);
});

test("redemption atomically debits database cost and records its loyalty transaction", async (t) => {
  const pool = createRedemptionPool();
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/loyalty/redemptions`, {
    method: "POST",
    headers: {
      ...(await authHeaders()),
      "content-type": "application/json",
      "Idempotency-Key": "retry-123",
    },
    body: JSON.stringify({ rewardId: REWARD_ID }),
  });

  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    redemptionId: REDEMPTION_ID,
    rewardId: REWARD_ID,
    pointsCost: "30",
    pointsBalance: "60",
    createdAt: "2026-02-03T04:05:06.000Z",
  });
  assert.deepEqual(pool.statements.map(({ sql }) => sql), [
    "BEGIN",
    "SELECT redemption_id FROM redemptions WHERE idempotency_key = $1",
    "SELECT reward_id, points_cost FROM rewards WHERE reward_id = $1 AND active = true FOR SHARE",
    "SELECT account_id, points_balance FROM loyalty_accounts WHERE guest_id = $1 FOR UPDATE",
    "UPDATE loyalty_accounts SET points_balance = points_balance - $1::bigint, updated_at = now() WHERE account_id = $2 AND guest_id = $3 AND points_balance >= $1::bigint RETURNING points_balance",
    "INSERT INTO redemptions (account_id, guest_id, reward_id, points_cost, idempotency_key) VALUES ($1, $2, $3, $4, $5) RETURNING redemption_id, created_at",
    "INSERT INTO loyalty_transactions (account_id, guest_id, transaction_type, points_delta, idempotency_key, redemption_id) VALUES ($1, $2, 'redeem', -($3::bigint), $4, $5)",
    "COMMIT",
  ]);
  assert.deepEqual(pool.statements[1].values, ["retry-123"]);
  assert.deepEqual(pool.statements[2].values, [REWARD_ID]);
  assert.deepEqual(pool.statements[3].values, [GUEST_ID]);
  assert.deepEqual(pool.statements[5].values, [ACCOUNT_ID, GUEST_ID, REWARD_ID, "30", "retry-123"]);
  assert.deepEqual(pool.statements[6].values, [
    ACCOUNT_ID,
    GUEST_ID,
    "30",
    `redemption:${REDEMPTION_ID}:debit`,
    REDEMPTION_ID,
  ]);
  assert.equal(pool.releases.length, 1);
  assert.equal(pool.releases[0], undefined);
});

test("insufficient points roll back without updating or inserting records", async (t) => {
  const pool = createRedemptionPool({ balance: "10", cost: "30" });
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/loyalty/redemptions`, {
    method: "POST",
    headers: {
      ...(await authHeaders()),
      "content-type": "application/json",
      "Idempotency-Key": "not-enough-points",
    },
    body: JSON.stringify({ rewardId: REWARD_ID }),
  });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: "Insufficient points." });
  assert.equal(pool.statements.at(-1).sql, "ROLLBACK");
  assert.equal(pool.statements.some(({ sql }) => sql.startsWith("UPDATE ")), false);
  assert.equal(pool.statements.some(({ sql }) => sql.startsWith("INSERT ")), false);
  assert.equal(pool.releases.length, 1);
});

test("duplicate idempotency keys roll back the attempted debit", async (t) => {
  const pool = createRedemptionPool({ duplicate: true });
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/loyalty/redemptions`, {
    method: "POST",
    headers: {
      ...(await authHeaders()),
      "content-type": "application/json",
      "Idempotency-Key": "already-used",
    },
    body: JSON.stringify({ rewardId: REWARD_ID }),
  });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: "A redemption already exists for this idempotency key.",
  });
  assert.equal(pool.statements.at(-1).sql, "ROLLBACK");
  assert.equal(pool.statements.some(({ sql }) => sql.startsWith("INSERT INTO loyalty_transactions")), false);
  assert.equal(pool.releases.length, 1);
});

test("already-used idempotency keys do not attempt a second debit", async (t) => {
  const pool = createRedemptionPool({ alreadyUsedKey: true });
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/loyalty/redemptions`, {
    method: "POST",
    headers: {
      ...(await authHeaders()),
      "content-type": "application/json",
      "Idempotency-Key": "already-used",
    },
    body: JSON.stringify({ rewardId: REWARD_ID }),
  });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: "A redemption already exists for this idempotency key.",
  });
  assert.equal(pool.statements.at(-1).sql, "ROLLBACK");
  assert.equal(pool.statements.some(({ sql }) => sql.startsWith("UPDATE ")), false);
  assert.equal(pool.statements.some(({ sql }) => sql.startsWith("INSERT ")), false);
});

test("inactive or unknown rewards are not redeemed", async (t) => {
  const pool = createRedemptionPool({ rewardActive: false });
  const baseUrl = await startTestServer(t, pool);
  const response = await fetch(`${baseUrl}/api/loyalty/redemptions`, {
    method: "POST",
    headers: {
      ...(await authHeaders()),
      "content-type": "application/json",
      "Idempotency-Key": "inactive-reward",
    },
    body: JSON.stringify({ rewardId: REWARD_ID }),
  });

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Reward is unavailable." });
  assert.equal(pool.statements.at(-1).sql, "ROLLBACK");
  assert.equal(pool.statements.some(({ sql }) => sql.startsWith("UPDATE ")), false);
  assert.equal(pool.statements.some(({ sql }) => sql.startsWith("INSERT ")), false);
});

test("redemption rejects extra body fields and invalid idempotency keys", async (t) => {
  const pool = createReadPool();
  const baseUrl = await startTestServer(t, pool);
  const headers = {
    ...(await authHeaders()),
    "content-type": "application/json",
  };
  const invalidRequests = [
    { headers: { ...headers, "Idempotency-Key": "missing-body-field" }, body: {} },
    {
      headers: { ...headers, "Idempotency-Key": "client-cost" },
      body: { rewardId: REWARD_ID, pointsCost: 1 },
    },
    { headers, body: { rewardId: REWARD_ID } },
    { headers: { ...headers, "Idempotency-Key": "contains spaces" }, body: { rewardId: REWARD_ID } },
    { headers: { ...headers, "Idempotency-Key": "invalid-reward" }, body: { rewardId: "not-a-uuid" } },
  ];

  for (const request of invalidRequests) {
    const response = await fetch(`${baseUrl}/api/loyalty/redemptions`, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify(request.body),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Invalid redemption request." });
  }
  assert.equal(pool.calls.length, 0);
});
