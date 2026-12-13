const { randomUUID } = require("node:crypto");
const { Pool } = require("pg");
const { assertLocalDatabaseUrls } = require("./seed-demo-loyalty");

const BASE_URL = "http://localhost:3000";
const DEMO_EMAIL = "guest@example.test";
const DEMO_REWARD_NAME = "DEMO - ResortOS Wallet Reward - 30 Points [SEED V1]";
const DEMO_CREDIT_KEY = "resortos:demo-seed:v1:guest@example.test:earn-90";
const TEST_LOCK_NAME = "resortos:live-redemption-e2e:v1";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const checks = {
  "Local database and BFF preflight passed": false,
  "Demo account starts with 90 points": false,
  "Exactly one active 30-point demo reward exists": false,
  "Exactly one 90-point seed credit exists": false,
  "No redemption exists for the demo reward before test": false,
  "Guest login returns HTTP 200": false,
  "Login token identifies the demo guest": false,
  "BFF account matches demo guest and 90-point starting balance": false,
  "First redemption returns HTTP 201": false,
  "First redemption response is successful": false,
  "Same-key retry is rejected as a duplicate": false,
  "Final account balance is 60 points": false,
  "Exactly one demo reward redemption exists": false,
  "Exactly one 30-point debit transaction exists": false,
  "Concurrent test lock acquired": false,
};

function readPasswordFromStdin() {
  return new Promise((resolve, reject) => {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      input += chunk;
    });
    process.stdin.on("end", () => resolve(input.replace(/\r?\n$/, "")));
    process.stdin.on("error", reject);
  });
}

async function fetchJson(path, options = {}) {
  try {
    const response = await fetch(`${BASE_URL}${path}`, {
      ...options,
      redirect: "error",
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      // Never print response contents.
    }
    return { status: response.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

function tokenSubject(token) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")).sub ?? null;
  } catch {
    return null;
  }
}

async function loadPreflight(pool) {
  const database = await pool.query("SELECT current_database() AS database_name");
  if (database.rows[0]?.database_name !== "resortos") {
    return { databaseIsResortos: false };
  }

  const accountResult = await pool.query(
    `SELECT guest.guest_id, account.account_id, account.points_balance
       FROM guests AS guest
       JOIN loyalty_accounts AS account ON account.guest_id = guest.guest_id
      WHERE lower(guest.email) = $1`,
    [DEMO_EMAIL]
  );
  const account = accountResult.rows.length === 1 ? accountResult.rows[0] : null;
  const rewardResult = await pool.query(
    `SELECT reward_id, points_cost, active
       FROM rewards
      WHERE name = $1`,
    [DEMO_REWARD_NAME]
  );
  const reward = rewardResult.rows.length === 1 ? rewardResult.rows[0] : null;

  const seedCreditResult = account
    ? await pool.query(
        `SELECT count(*)::integer AS count
           FROM loyalty_transactions
          WHERE guest_id = $1 AND account_id = $2
            AND transaction_type = 'earn'
            AND points_delta = 90
            AND idempotency_key = $3`,
        [account.guest_id, account.account_id, DEMO_CREDIT_KEY]
      )
    : { rows: [{ count: 0 }] };
  const existingRedemptions = reward
    ? await pool.query(
        `SELECT count(*)::integer AS count
           FROM redemptions
          WHERE reward_id = $1`,
        [reward.reward_id]
      )
    : { rows: [{ count: -1 }] };

  return {
    databaseIsResortos: true,
    account,
    reward,
    hasStartingBalance: account?.points_balance === "90",
    hasSingleSeedCredit: seedCreditResult.rows[0]?.count === 1,
    hasExpectedReward: Boolean(
      reward && reward.active === true && reward.points_cost === "30"
    ),
    hasNoPriorRedemptions: existingRedemptions.rows[0]?.count === 0,
  };
}

async function verifyFinalState(pool, preflight, idempotencyKey) {
  const { account, reward } = preflight;
  const finalAccount = await pool.query(
    `SELECT points_balance
       FROM loyalty_accounts
      WHERE account_id = $1 AND guest_id = $2`,
    [account.account_id, account.guest_id]
  );
  checks["Final account balance is 60 points"] =
    finalAccount.rows.length === 1 && finalAccount.rows[0].points_balance === "60";

  const redemptionResult = await pool.query(
    `SELECT redemption_id, guest_id, account_id, points_cost, idempotency_key
       FROM redemptions
      WHERE reward_id = $1`,
    [reward.reward_id]
  );
  const redemption = redemptionResult.rows[0];
  checks["Exactly one demo reward redemption exists"] =
    redemptionResult.rows.length === 1 &&
    redemption.guest_id === account.guest_id &&
    redemption.account_id === account.account_id &&
    redemption.points_cost === "30" &&
    redemption.idempotency_key === idempotencyKey;

  const debitResult = redemption
    ? await pool.query(
        `SELECT count(*)::integer AS count
           FROM loyalty_transactions
          WHERE redemption_id = $1 AND account_id = $2 AND guest_id = $3
            AND transaction_type = 'redeem' AND points_delta = -30`,
        [redemption.redemption_id, account.account_id, account.guest_id]
      )
    : { rows: [{ count: 0 }] };
  checks["Exactly one 30-point debit transaction exists"] =
    debitResult.rows[0]?.count === 1;
}

async function run() {
  let password = "";
  let token = "";
  let requestHeaders = null;
  let requestBody = "";
  let idempotencyKey = "";
  let pool = null;
  let lockClient = null;
  let lockAcquired = false;
  let preflight = null;
  let redemptionAttempted = false;

  try {
    password = await readPasswordFromStdin();
    await assertLocalDatabaseUrls(process.env);
    pool = new Pool({
      connectionString: process.env.POSTGRES_URL,
      connectionTimeoutMillis: 5_000,
    });
    lockClient = await pool.connect();
    const lock = await lockClient.query(
      "SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS acquired",
      [TEST_LOCK_NAME]
    );
    lockAcquired = lock.rows[0]?.acquired === true;
    checks["Concurrent test lock acquired"] = lockAcquired;

    if (lockAcquired) {
      preflight = await loadPreflight(pool);
      checks["Local database and BFF preflight passed"] = preflight.databaseIsResortos === true;
      checks["Demo account starts with 90 points"] = preflight.hasStartingBalance === true;
      checks["Exactly one active 30-point demo reward exists"] = preflight.hasExpectedReward === true;
      checks["Exactly one 90-point seed credit exists"] = preflight.hasSingleSeedCredit === true;
      checks["No redemption exists for the demo reward before test"] =
        preflight.hasNoPriorRedemptions === true;

      const canTest =
        preflight.databaseIsResortos === true &&
        preflight.hasStartingBalance === true &&
        preflight.hasExpectedReward === true &&
        preflight.hasSingleSeedCredit === true &&
        preflight.hasNoPriorRedemptions === true &&
        password.length > 0;

      if (canTest) {
        const login = await fetchJson("/api/auth/guest/login", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ email: DEMO_EMAIL, password }),
        });
        password = "";
        checks["Guest login returns HTTP 200"] = login.status === 200;
        token = typeof login.body?.accessToken === "string" ? login.body.accessToken : "";
        const subject = token ? tokenSubject(token) : null;
        checks["Login token identifies the demo guest"] =
          login.body?.tokenType === "Bearer" && subject === preflight.account.guest_id;

        if (token && subject === preflight.account.guest_id) {
          requestHeaders = {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json",
          };
          const account = await fetchJson("/api/loyalty/account", {
            method: "GET",
            headers: requestHeaders,
          });
          const accountIdentityMatches =
            account.body?.guestId === undefined ||
            account.body.guestId === preflight.account.guest_id;
          const accountBalanceMatches =
            account.body?.pointsBalance === "90" || account.body?.pointsBalance === 90;
          const accountMatches =
            account.status === 200 && accountIdentityMatches && accountBalanceMatches;
          checks["BFF account matches demo guest and 90-point starting balance"] = accountMatches;

          if (accountMatches) {
            idempotencyKey = randomUUID();
            requestHeaders["Idempotency-Key"] = idempotencyKey;
            requestBody = JSON.stringify({ rewardId: preflight.reward.reward_id });

            redemptionAttempted = true;
            const first = await fetchJson("/api/loyalty/redemptions", {
              method: "POST",
              headers: requestHeaders,
              body: requestBody,
            });
            checks["First redemption returns HTTP 201"] = first.status === 201;
            checks["First redemption response is successful"] = Boolean(
              first.status === 201 &&
              UUID_PATTERN.test(first.body?.redemptionId) &&
              first.body.rewardId === preflight.reward.reward_id &&
              first.body.pointsCost === "30" &&
              first.body.pointsBalance === "60" &&
              typeof first.body.createdAt === "string" &&
              Number.isFinite(Date.parse(first.body.createdAt))
            );

            const retry = await fetchJson("/api/loyalty/redemptions", {
              method: "POST",
              headers: requestHeaders,
              body: requestBody,
            });
            checks["Same-key retry is rejected as a duplicate"] =
              retry.status === 409 &&
              retry.body?.error === "A redemption already exists for this idempotency key.";
          }
        }
      }
    }
  } catch {
    // All diagnostic output is limited to the fixed checks below.
  } finally {
    password = "";
    if (redemptionAttempted && pool && preflight?.account && preflight?.reward && idempotencyKey) {
      try {
        await verifyFinalState(pool, preflight, idempotencyKey);
      } catch {
        // Leave the final SQL checks as FAIL without exposing response or database details.
      }
    }

    if (lockClient) {
      let discardLockClient = false;
      if (lockAcquired) {
        try {
          const unlock = await lockClient.query(
            "SELECT pg_advisory_unlock(hashtext($1)::bigint) AS released",
            [TEST_LOCK_NAME]
          );
          if (unlock.rows[0]?.released !== true) discardLockClient = true;
        } catch {
          discardLockClient = true;
        }
      }
      lockClient.release(discardLockClient ? new Error("E2E lock release failed.") : undefined);
    }
    if (pool) {
      try {
        await pool.end();
      } catch {
        // No connection details are written to output.
      }
    }

    token = "";
    requestHeaders = null;
    requestBody = "";
    idempotencyKey = "";
    for (const [name, passed] of Object.entries(checks)) {
      console.log(`${name}: ${passed ? "PASS" : "FAIL"}`);
    }
    if (Object.values(checks).some((passed) => !passed)) process.exitCode = 1;
  }
}

run();
