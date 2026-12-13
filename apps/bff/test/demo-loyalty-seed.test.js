const assert = require("node:assert/strict");
const test = require("node:test");
const {
  assertLocalDatabaseUrls,
  seedDemoLoyaltyData,
} = require("../scripts/seed-demo-loyalty");

const GUEST_ID = "e30736e2-9302-4d4e-aa5a-06b386966e76";
const ACCOUNT_ID = "c437f56c-3bcc-477b-9075-c58fbad58ba9";
const REWARD_ID = "f0dfc2f5-8cfe-4a35-b848-0c5d99396de4";

function createSeedPool({ failTransactionInsert = false } = {}) {
  const state = {
    pointsBalance: "0",
    reward: null,
    credit: null,
  };
  const calls = [];
  const releases = [];
  let snapshot = null;

  const client = {
    async query(sql, values = []) {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });

      if (sql === "BEGIN") {
        snapshot = {
          pointsBalance: state.pointsBalance,
          reward: state.reward && { ...state.reward },
          credit: state.credit && { ...state.credit },
        };
        return { rows: [] };
      }
      if (sql === "COMMIT") {
        snapshot = null;
        return { rows: [] };
      }
      if (sql === "ROLLBACK") {
        Object.assign(state, snapshot);
        snapshot = null;
        return { rows: [] };
      }
      if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
      if (sql.includes("FROM guests")) {
        return { rows: [{ guest_id: GUEST_ID }] };
      }
      if (sql.includes("FROM loyalty_accounts")) {
        return { rows: [{ account_id: ACCOUNT_ID }] };
      }
      if (sql.includes("FROM rewards")) {
        return { rows: state.reward ? [{ ...state.reward }] : [] };
      }
      if (sql.includes("INSERT INTO rewards")) {
        state.reward = {
          reward_id: REWARD_ID,
          name: values[0],
          points_cost: String(values[1]),
          active: values[2],
        };
        return { rowCount: 1, rows: [{ ...state.reward }] };
      }
      if (sql.includes("FROM loyalty_transactions")) {
        return { rows: state.credit ? [{ ...state.credit }] : [] };
      }
      if (sql.includes("UPDATE loyalty_accounts")) {
        state.pointsBalance = String(BigInt(state.pointsBalance) + BigInt(values[0]));
        return { rows: [{ points_balance: state.pointsBalance }] };
      }
      if (sql.includes("INSERT INTO loyalty_transactions")) {
        if (failTransactionInsert) throw new Error("simulated ledger insert failure");
        state.credit = {
          account_id: values[0],
          guest_id: values[1],
          transaction_type: "earn",
          points_delta: String(values[2]),
          idempotency_key: values[3],
        };
        return { rowCount: 1, rows: [{ transaction_id: "a2bb1f87-6f5c-4af9-96b7-e886eb60f1c3" }] };
      }
      throw new Error("Unexpected seed query.");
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

test("demo seed creates a marked 30-point reward and a 90-point earn transaction", async () => {
  const pool = createSeedPool();

  const result = await seedDemoLoyaltyData(pool);

  assert.deepEqual(result, { rewardCreated: true, creditApplied: true });
  assert.equal(pool.state.pointsBalance, "90");
  assert.deepEqual(pool.state.reward, {
    reward_id: REWARD_ID,
    name: "DEMO - ResortOS Wallet Reward - 30 Points [SEED V1]",
    points_cost: "30",
    active: true,
  });
  assert.deepEqual(pool.state.credit, {
    account_id: ACCOUNT_ID,
    guest_id: GUEST_ID,
    transaction_type: "earn",
    points_delta: "90",
    idempotency_key: "resortos:demo-seed:v1:guest@example.test:earn-90",
  });
  assert.equal(pool.calls[0].sql, "BEGIN");
  assert.match(pool.calls[1].sql, /pg_advisory_xact_lock/);
  const rewardInsert = pool.calls.find(({ sql }) => sql.startsWith("INSERT INTO rewards"));
  assert.match(rewardInsert.sql, /VALUES \(\$1, \$2, \$3\)/);
  assert.deepEqual(rewardInsert.values, [
    "DEMO - ResortOS Wallet Reward - 30 Points [SEED V1]",
    30,
    true,
  ]);
  const creditInsert = pool.calls.find(({ sql }) => sql.startsWith("INSERT INTO loyalty_transactions"));
  assert.match(creditInsert.sql, /VALUES \(\$1, \$2, 'earn', \$3, \$4\)/);
  assert.deepEqual(creditInsert.values, [
    ACCOUNT_ID,
    GUEST_ID,
    90,
    "resortos:demo-seed:v1:guest@example.test:earn-90",
  ]);
  assert.equal(pool.calls.at(-1).sql, "COMMIT");
  assert.equal(pool.releases.length, 1);
});

test("re-running the seed does not duplicate the reward or credit points twice", async () => {
  const pool = createSeedPool();

  assert.deepEqual(await seedDemoLoyaltyData(pool), {
    rewardCreated: true,
    creditApplied: true,
  });
  assert.deepEqual(await seedDemoLoyaltyData(pool), {
    rewardCreated: false,
    creditApplied: false,
  });

  assert.equal(pool.state.pointsBalance, "90");
  assert.equal(pool.state.reward.reward_id, REWARD_ID);
  assert.equal(pool.state.credit.points_delta, "90");
  assert.equal(pool.calls.filter(({ sql }) => sql.startsWith("INSERT INTO rewards")).length, 1);
  assert.equal(pool.calls.filter(({ sql }) => sql.startsWith("UPDATE loyalty_accounts")).length, 1);
  assert.equal(pool.calls.filter(({ sql }) => sql.startsWith("INSERT INTO loyalty_transactions")).length, 1);
});

test("seed rolls back reward and balance changes when ledger insertion fails", async () => {
  const pool = createSeedPool({ failTransactionInsert: true });

  await assert.rejects(seedDemoLoyaltyData(pool), /simulated ledger insert failure/);

  assert.equal(pool.state.pointsBalance, "0");
  assert.equal(pool.state.reward, null);
  assert.equal(pool.state.credit, null);
  assert.equal(pool.calls.at(-1).sql, "ROLLBACK");
  assert.equal(pool.calls.some(({ sql }) => sql === "COMMIT"), false);
  assert.equal(pool.releases.length, 1);
});

test("demo seed accepts hostnames resolving only to IPv4 and IPv6 loopback", async () => {
  const resolvedHosts = [];
  await assertLocalDatabaseUrls({
    POSTGRES_URL: "postgresql://postgres.local/resortos",
    MONGODB_URL: "mongodb://mongo.local/resortos",
  }, async (hostname) => {
    resolvedHosts.push(hostname);
    return hostname === "postgres.local"
      ? [{ address: "127.4.5.6", family: 4 }]
      : [{ address: "0:0:0:0:0:0:0:1", family: 6 }];
  });

  assert.deepEqual(resolvedHosts, ["postgres.local", "mongo.local"]);
});

test("demo seed rejects a hostname with any non-loopback resolution", async () => {
  await assert.rejects(
    assertLocalDatabaseUrls({
      POSTGRES_URL: "postgresql://postgres.local/resortos",
      MONGODB_URL: "mongodb://mongo.local/resortos",
    }, async () => [
      { address: "127.0.0.1", family: 4 },
      { address: "10.10.0.12", family: 4 },
    ]),
    (error) => error.code === "NON_LOOPBACK_DATABASE_HOST"
  );
});

test("demo seed handles DNS resolution failures with a safe error", async () => {
  await assert.rejects(
    assertLocalDatabaseUrls({
      POSTGRES_URL: "postgresql://postgres.local/resortos",
      MONGODB_URL: "mongodb://mongo.local/resortos",
    }, async () => {
      throw new Error("resolver detail");
    }),
    (error) =>
      error.code === "LOCAL_DATABASE_DNS_FAILED" &&
      error.message === "A local database hostname could not be safely resolved."
  );
});
