const {
  connectDatabases,
  closeDatabases,
  getPostgresPool,
} = require("../src/database");
const { lookup } = require("node:dns/promises");
const { isIP } = require("node:net");

const DEMO_GUEST_EMAIL = "guest@example.test";
const DEMO_REWARD_NAME = "DEMO - ResortOS Wallet Reward - 30 Points [SEED V1]";
const DEMO_REWARD_COST = 30;
const DEMO_CREDIT_POINTS = 90;
const DEMO_CREDIT_IDEMPOTENCY_KEY =
  "resortos:demo-seed:v1:guest@example.test:earn-90";
const DEMO_SEED_LOCK_NAME = "resortos:demo-loyalty-seed:v1";
const DATABASE_URL_NAMES = ["POSTGRES_URL", "MONGODB_URL"];

function localDatabaseError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function isLoopbackAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    return address.startsWith("127.");
  }
  if (family === 6) {
    try {
      return new URL(`http://[${address}]/`).hostname.toLowerCase() === "[::1]";
    } catch {
      return false;
    }
  }
  return false;
}

async function assertLocalDatabaseUrls(env = process.env, resolveHost = lookupAll) {
  for (const name of DATABASE_URL_NAMES) {
    let hostname;
    try {
      hostname = new URL(env[name]).hostname.toLowerCase();
      if (hostname.startsWith("[") && hostname.endsWith("]")) {
        hostname = hostname.slice(1, -1);
      }
      if (!hostname) throw new Error("empty host");
    } catch {
      throw localDatabaseError(
        "LOCAL_DATABASE_URL_INVALID",
        "Local database configuration is missing or invalid."
      );
    }

    let addresses;
    try {
      addresses = await resolveHost(hostname);
    } catch {
      throw localDatabaseError(
        "LOCAL_DATABASE_DNS_FAILED",
        "A local database hostname could not be safely resolved."
      );
    }

    if (
      !Array.isArray(addresses) ||
      addresses.length === 0 ||
      addresses.some((entry) =>
        !entry ||
        typeof entry.address !== "string" ||
        (entry.family !== 4 && entry.family !== 6) ||
        isIP(entry.address) !== entry.family ||
        !isLoopbackAddress(entry.address)
      )
    ) {
      throw localDatabaseError(
        "NON_LOOPBACK_DATABASE_HOST",
        "Demo loyalty seeding requires database hosts that resolve only to loopback addresses."
      );
    }
  }
}

function lookupAll(hostname) {
  return lookup(hostname, { all: true, verbatim: true });
}

function seedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function seedDemoLoyaltyData(pool) {
  const client = await pool.connect();
  let transactionOpen = false;
  let discardClient = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1)::bigint)",
      [DEMO_SEED_LOCK_NAME]
    );

    const guestResult = await client.query(
      `SELECT guest_id
         FROM guests
        WHERE lower(email) = $1
        FOR KEY SHARE`,
      [DEMO_GUEST_EMAIL]
    );
    const guestId = guestResult.rows[0]?.guest_id;
    if (!guestId) {
      throw seedError("DEMO_GUEST_NOT_FOUND", "Demo guest was not found.");
    }

    const accountResult = await client.query(
      `SELECT account_id
         FROM loyalty_accounts
        WHERE guest_id = $1
        FOR UPDATE`,
      [guestId]
    );
    const account = accountResult.rows[0];
    if (!account) {
      throw seedError("DEMO_ACCOUNT_NOT_FOUND", "Demo loyalty account was not found.");
    }

    const rewardResult = await client.query(
      `SELECT reward_id, points_cost, active
         FROM rewards
        WHERE name = $1
        FOR UPDATE`,
      [DEMO_REWARD_NAME]
    );
    if (rewardResult.rows.length > 1) {
      throw seedError("DEMO_REWARD_CONFLICT", "Multiple demo rewards use the seed marker.");
    }

    let reward = rewardResult.rows[0];
    let rewardCreated = false;
    if (!reward) {
      const insertedReward = await client.query(
        `INSERT INTO rewards (name, points_cost, active)
         VALUES ($1, $2, $3)
         RETURNING reward_id, points_cost, active`,
        [DEMO_REWARD_NAME, DEMO_REWARD_COST, true]
      );
      reward = insertedReward.rows[0];
      if (!reward) {
        throw new Error("Demo reward was not inserted.");
      }
      rewardCreated = true;
    } else if (
      BigInt(reward.points_cost) !== BigInt(DEMO_REWARD_COST) ||
      reward.active !== true
    ) {
      throw seedError(
        "DEMO_REWARD_CONFLICT",
        "The marked demo reward exists with unexpected settings."
      );
    }

    const ledgerResult = await client.query(
      `SELECT account_id, guest_id, transaction_type, points_delta
         FROM loyalty_transactions
        WHERE idempotency_key = $1
        FOR UPDATE`,
      [DEMO_CREDIT_IDEMPOTENCY_KEY]
    );
    if (ledgerResult.rows.length > 1) {
      throw seedError("DEMO_CREDIT_CONFLICT", "Multiple ledger entries use the demo seed key.");
    }

    const existingCredit = ledgerResult.rows[0];
    if (existingCredit) {
      const matchesSeed =
        existingCredit.account_id === account.account_id &&
        existingCredit.guest_id === guestId &&
        existingCredit.transaction_type === "earn" &&
        BigInt(existingCredit.points_delta) === BigInt(DEMO_CREDIT_POINTS);
      if (!matchesSeed) {
        throw seedError("DEMO_CREDIT_CONFLICT", "The demo seed key is already used by another ledger entry.");
      }

      await client.query("COMMIT");
      transactionOpen = false;
      return { rewardCreated, creditApplied: false };
    }

    const balanceResult = await client.query(
      `UPDATE loyalty_accounts
          SET points_balance = points_balance + $1::bigint,
              updated_at = now()
        WHERE account_id = $2 AND guest_id = $3
        RETURNING points_balance`,
      [DEMO_CREDIT_POINTS, account.account_id, guestId]
    );
    if (!balanceResult.rows[0]) {
      throw seedError("DEMO_ACCOUNT_NOT_FOUND", "Demo loyalty account was not found.");
    }

    const transactionResult = await client.query(
      `INSERT INTO loyalty_transactions
         (account_id, guest_id, transaction_type, points_delta, idempotency_key)
       VALUES ($1, $2, 'earn', $3, $4)
       RETURNING transaction_id`,
      [account.account_id, guestId, DEMO_CREDIT_POINTS, DEMO_CREDIT_IDEMPOTENCY_KEY]
    );
    if (transactionResult.rowCount !== 1) {
      throw new Error("Demo credit transaction was not inserted.");
    }

    await client.query("COMMIT");
    transactionOpen = false;
    return { rewardCreated, creditApplied: true };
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
    await assertLocalDatabaseUrls();
    await connectDatabases();
    const result = await seedDemoLoyaltyData(getPostgresPool());
    if (result.creditApplied) {
      console.log(
        result.rewardCreated
          ? "Demo reward created and 90-point ledger credit applied."
          : "Demo reward already existed; 90-point ledger credit applied."
      );
    } else {
      console.log("Demo loyalty seed already applied; no points were credited.");
    }
  } catch (error) {
    if (error?.code === "DEMO_GUEST_NOT_FOUND") {
      console.error("Demo guest was not found.");
    } else if (error?.code === "DEMO_ACCOUNT_NOT_FOUND") {
      console.error("Demo loyalty account was not found.");
    } else if (error?.code === "DEMO_REWARD_CONFLICT" || error?.code === "DEMO_CREDIT_CONFLICT") {
      console.error("Demo loyalty seed data conflicts with existing records.");
    } else if (
      error?.code === "LOCAL_DATABASE_URL_INVALID" ||
      error?.code === "LOCAL_DATABASE_DNS_FAILED" ||
      error?.code === "NON_LOOPBACK_DATABASE_HOST"
    ) {
      console.error(error.message);
    } else {
      console.error("Demo loyalty seeding failed. Check local database configuration.");
    }
    process.exitCode = 1;
  } finally {
    try {
      await closeDatabases();
    } catch {
      console.error("Database connections could not be closed cleanly.");
      process.exitCode = 1;
    }
  }
}

if (require.main === module) {
  main();
}

module.exports = { assertLocalDatabaseUrls, seedDemoLoyaltyData };
