const {
  connectDatabases,
  closeDatabases,
  getPostgresPool,
} = require("../src/database");
const { hashGuestPassword } = require("../src/auth/passwords");

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_DISPLAY_NAME_BYTES = 200;
const MAX_EMAIL_BYTES = 254;
const MIN_PASSWORD_BYTES = 12;
const MAX_PASSWORD_BYTES = 1024;
const DUPLICATE_EMAIL_CONSTRAINTS = new Set([
  "guests_email_lower_unique_idx",
  "guests_email_key",
]);

class ProvisioningInputError extends Error {}

function normalizeGuestArguments(args) {
  if (!Array.isArray(args) || args.length !== 2) {
    throw new ProvisioningInputError(
      'Usage: provision:demo-guest -- "Display Name" "email@example.test"'
    );
  }
  if (typeof args[0] !== "string" || typeof args[1] !== "string") {
    throw new ProvisioningInputError("Display name or email is invalid.");
  }

  const displayName = args[0].trim();
  const email = args[1].trim().toLowerCase();
  if (
    Buffer.byteLength(displayName, "utf8") === 0 ||
    Buffer.byteLength(displayName, "utf8") > MAX_DISPLAY_NAME_BYTES ||
    Buffer.byteLength(email, "utf8") === 0 ||
    Buffer.byteLength(email, "utf8") > MAX_EMAIL_BYTES ||
    !EMAIL_PATTERN.test(email)
  ) {
    throw new ProvisioningInputError("Display name or email is invalid.");
  }

  return { displayName, email };
}

function validateProvisioningPassword(password) {
  if (
    typeof password !== "string" ||
    Buffer.byteLength(password, "utf8") < MIN_PASSWORD_BYTES ||
    Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES
  ) {
    throw new ProvisioningInputError(
      "Set RESORTOS_DEMO_GUEST_PASSWORD to a password between 12 and 1024 bytes."
    );
  }
}

function isDuplicateEmailError(error) {
  return (
    error?.code === "23505" &&
    DUPLICATE_EMAIL_CONSTRAINTS.has(error.constraint)
  );
}

async function insertDemoGuest(identity, password, pool, hashPassword = hashGuestPassword) {
  const passwordHash = await hashPassword(password);
  const result = await pool.query(
    `WITH inserted_guest AS (
       INSERT INTO guests (display_name, email, password_hash)
       VALUES ($1, $2, $3)
       RETURNING guest_id
     )
     INSERT INTO loyalty_accounts (guest_id)
     SELECT guest_id FROM inserted_guest
     RETURNING guest_id`,
    [identity.displayName, identity.email, passwordHash]
  );
  return result.rows[0].guest_id;
}

async function main(args = process.argv.slice(2)) {
  let password = process.env.RESORTOS_DEMO_GUEST_PASSWORD;
  delete process.env.RESORTOS_DEMO_GUEST_PASSWORD;

  try {
    const identity = normalizeGuestArguments(args);
    validateProvisioningPassword(password);

    await connectDatabases();
    const guestId = await insertDemoGuest(
      identity,
      password,
      getPostgresPool()
    );
    console.log(`Demo guest provisioned. Guest ID: ${guestId}`);
  } catch (error) {
    if (error instanceof ProvisioningInputError) {
      console.error(error.message);
    } else if (isDuplicateEmailError(error)) {
      console.error("A guest with this email already exists.");
    } else {
      console.error(
        "Guest provisioning failed. Check local database configuration and availability."
      );
    }
    process.exitCode = 1;
  } finally {
    password = "";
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
  insertDemoGuest,
  isDuplicateEmailError,
  normalizeGuestArguments,
  validateProvisioningPassword,
};
