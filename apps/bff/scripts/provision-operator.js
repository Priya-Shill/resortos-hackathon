const { Pool } = require("pg");
const { hashGuestPassword } = require("../src/auth/passwords");

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_BYTES = 12;
const MAX_PASSWORD_BYTES = 1024;

function normalizeOperatorArguments(args) {
  if (!Array.isArray(args) || args.length !== 2) {
    throw new Error('Usage: provision:operator -- "Display Name" "email@example.test"');
  }
  const displayName = args[0].trim();
  const email = args[1].trim().toLowerCase();
  if (!displayName || Buffer.byteLength(displayName) > 200 ||
      !EMAIL_PATTERN.test(email) || Buffer.byteLength(email) > 254) {
    throw new Error("Operator name or email is invalid.");
  }
  return { displayName, email };
}

function validatePassword(password) {
  if (typeof password !== "string" || Buffer.byteLength(password) < MIN_PASSWORD_BYTES ||
      Buffer.byteLength(password) > MAX_PASSWORD_BYTES) {
    throw new Error("Password must be between 12 and 1024 bytes.");
  }
}

function readHiddenPassword() {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
    return Promise.reject(new Error("Run this provisioning command in an interactive terminal."));
  }
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    let value = "";
    process.stderr.write("Operator password (input hidden): ");
    input.setRawMode(true);
    input.resume();
    const finish = (error) => {
      input.setRawMode(false);
      input.pause();
      input.removeListener("data", onData);
      process.stderr.write("\n");
      if (error) reject(error); else resolve(value);
    };
    const onData = (chunk) => {
      for (const character of chunk.toString("utf8")) {
        if (character === "\u0003") return finish(new Error("Provisioning cancelled."));
        if (character === "\r" || character === "\n") return finish();
        if (character === "\u0008" || character === "\u007f") value = value.slice(0, -1);
        else if (character >= " ") value += character;
      }
    };
    input.on("data", onData);
  });
}

async function provisionOperator(identity, password, pool, hashPassword = hashGuestPassword) {
  const passwordHash = await hashPassword(password);
  const result = await pool.query(
    `WITH updated AS (
       UPDATE operators SET password_hash=$3
        WHERE lower(email)=lower($2) AND password_hash IS NULL
        RETURNING operator_id
     ), inserted AS (
       INSERT INTO operators (display_name, email, password_hash)
       SELECT $1,$2,$3
        WHERE NOT EXISTS (SELECT 1 FROM operators WHERE lower(email)=lower($2))
       RETURNING operator_id
     )
     SELECT operator_id FROM updated
     UNION ALL
     SELECT operator_id FROM inserted`,
    [identity.displayName, identity.email, passwordHash]
  );
  if (!result.rows[0]) throw new Error("Operator already has login credentials.");
  return result.rows[0].operator_id;
}

async function main(args = process.argv.slice(2)) {
  let pool;
  let password = "";
  try {
    const identity = normalizeOperatorArguments(args);
    password = await readHiddenPassword();
    validatePassword(password);
    if (!process.env.POSTGRES_URL) throw new Error("PostgreSQL configuration is unavailable.");
    pool = new Pool({ connectionString: process.env.POSTGRES_URL });
    const check = await pool.query("SELECT current_database() AS database_name");
    if (check.rows[0]?.database_name !== "resortos") throw new Error("Refusing to provision outside the resortos database.");
    await provisionOperator(identity, password, pool);
    console.log("Operator provisioned. Sign in using the operator login endpoint.");
  } catch (error) {
    if (error?.code === "23505") console.error("An operator with this email already exists.");
    else console.error(error.message || "Operator provisioning failed.");
    process.exitCode = 1;
  } finally {
    password = "";
    if (pool) await pool.end().catch(() => {
      console.error("Database connection could not be closed cleanly.");
      process.exitCode = 1;
    });
  }
}

if (require.main === module) main();

module.exports = { normalizeOperatorArguments, validatePassword, provisionOperator };
