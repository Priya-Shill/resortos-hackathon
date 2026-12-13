const {
  connectDatabases,
  closeDatabases,
  getPostgresPool,
} = require("../src/database");

const DEMO_GUEST_EMAIL = "guest@example.test";
const LOCAL_DATABASE_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function assertLocalDatabaseUrls(env = process.env) {
  for (const name of ["POSTGRES_URL", "MONGODB_URL"]) {
    let hostname;
    try {
      hostname = new URL(env[name]).hostname.toLowerCase();
    } catch {
      throw new Error("Local database configuration is missing or invalid.");
    }
    if (!LOCAL_DATABASE_HOSTS.has(hostname)) {
      throw new Error("Loyalty account repair is restricted to local databases.");
    }
  }
}

async function ensureDemoLoyaltyAccount(pool, email = DEMO_GUEST_EMAIL) {
  const client = await pool.connect();
  let transactionOpen = false;
  let discardClient = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    const guestResult = await client.query(
      `SELECT guest_id
         FROM guests
        WHERE lower(email) = $1
        FOR KEY SHARE`,
      [email]
    );
    const guestId = guestResult.rows[0]?.guest_id;
    if (!guestId) {
      const error = new Error("Demo guest was not found.");
      error.code = "DEMO_GUEST_NOT_FOUND";
      throw error;
    }

    const accountResult = await client.query(
      `INSERT INTO loyalty_accounts (guest_id)
       VALUES ($1)
       ON CONFLICT (guest_id) DO NOTHING
       RETURNING account_id`,
      [guestId]
    );

    await client.query("COMMIT");
    transactionOpen = false;
    return accountResult.rowCount === 1 ? "created" : "already_exists";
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
    assertLocalDatabaseUrls();
    await connectDatabases();
    const result = await ensureDemoLoyaltyAccount(getPostgresPool());
    console.log(
      result === "created"
        ? "Demo loyalty account created using database defaults."
        : "Demo loyalty account already exists; no changes made."
    );
  } catch (error) {
    if (error?.code === "DEMO_GUEST_NOT_FOUND") {
      console.error("Demo guest was not found.");
    } else if (error?.message === "Loyalty account repair is restricted to local databases.") {
      console.error(error.message);
    } else {
      console.error("Demo loyalty account repair failed. Check local database configuration.");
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

module.exports = {
  assertLocalDatabaseUrls,
  ensureDemoLoyaltyAccount,
};
