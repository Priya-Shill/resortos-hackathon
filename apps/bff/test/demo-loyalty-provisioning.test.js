const assert = require("node:assert/strict");
const test = require("node:test");
const {
  assertLocalDatabaseUrls,
  ensureDemoLoyaltyAccount,
} = require("../scripts/repair-demo-loyalty-account");

const GUEST_ID = "e30736e2-9302-4d4e-aa5a-06b386966e76";
const ACCOUNT_ID = "c437f56c-3bcc-477b-9075-c58fbad58ba9";

function createRepairPool({ guestExists = true, insertCount = 1, insertError } = {}) {
  const calls = [];
  const releases = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rowCount: null, rows: [] };
      }
      if (sql.includes("FROM guests")) {
        return { rowCount: guestExists ? 1 : 0, rows: guestExists ? [{ guest_id: GUEST_ID }] : [] };
      }
      if (sql.includes("INSERT INTO loyalty_accounts")) {
        if (insertError) throw insertError;
        return {
          rowCount: insertCount,
          rows: insertCount ? [{ account_id: ACCOUNT_ID }] : [],
        };
      }
      throw new Error("Unexpected repair query.");
    },
    release(error) {
      releases.push(error);
    },
  };

  return {
    calls,
    releases,
    async connect() {
      return client;
    },
  };
}

test("local repair creates an account using schema defaults in a transaction", async () => {
  const pool = createRepairPool();

  const result = await ensureDemoLoyaltyAccount(pool);

  assert.equal(result, "created");
  assert.deepEqual(pool.calls.map(({ sql }) => sql), [
    "BEGIN",
    "SELECT guest_id FROM guests WHERE lower(email) = $1 FOR KEY SHARE",
    "INSERT INTO loyalty_accounts (guest_id) VALUES ($1) ON CONFLICT (guest_id) DO NOTHING RETURNING account_id",
    "COMMIT",
  ]);
  assert.deepEqual(pool.calls[1].values, ["guest@example.test"]);
  assert.deepEqual(pool.calls[2].values, [GUEST_ID]);
  assert.equal(pool.calls[2].sql.includes("points_balance"), false);
  assert.equal(pool.calls[2].sql.includes("tier"), false);
  assert.equal(pool.releases.length, 1);
  assert.equal(pool.releases[0], undefined);
});

test("local repair treats an existing account as a no-op without resetting it", async () => {
  const pool = createRepairPool({ insertCount: 0 });

  const result = await ensureDemoLoyaltyAccount(pool);

  assert.equal(result, "already_exists");
  const insert = pool.calls.find(({ sql }) => sql.startsWith("INSERT INTO loyalty_accounts"));
  assert.match(insert.sql, /ON CONFLICT \(guest_id\) DO NOTHING/);
  assert.doesNotMatch(insert.sql, /DO UPDATE|points_balance|tier\s*=/i);
  assert.equal(pool.calls.at(-1).sql, "COMMIT");
});

test("local repair rolls back when account insertion fails", async () => {
  const insertError = new Error("simulated insert failure");
  const pool = createRepairPool({ insertError });

  await assert.rejects(ensureDemoLoyaltyAccount(pool), (error) => error === insertError);

  assert.equal(pool.calls.at(-1).sql, "ROLLBACK");
  assert.equal(pool.calls.some(({ sql }) => sql === "COMMIT"), false);
  assert.equal(pool.releases.length, 1);
  assert.equal(pool.releases[0], undefined);
});

test("local repair refuses non-local database hosts", () => {
  assert.doesNotThrow(() => assertLocalDatabaseUrls({
    POSTGRES_URL: "postgresql://localhost/resortos",
    MONGODB_URL: "mongodb://127.0.0.1/resortos",
  }));
  assert.throws(() => assertLocalDatabaseUrls({
    POSTGRES_URL: "postgresql://database.example/resortos",
    MONGODB_URL: "mongodb://localhost/resortos",
  }), /restricted to local databases/);
});
