const BASE_URL = "http://localhost:3000";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const checks = {
  "Guest login returns HTTP 200": false,
  "Guest login response has expected structure": false,
  "Loyalty account returns HTTP 200": false,
  "Loyalty account response has expected structure": false,
  "Transactions return HTTP 200": false,
  "Transactions response has expected structure": false,
  "Rewards return HTTP 200": false,
  "Rewards response has expected structure": false,
  "Account rejects unauthenticated requests": false,
  "Transactions reject unauthenticated requests": false,
  "Rewards reject unauthenticated requests": false,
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
      // Response content is intentionally kept out of diagnostic output.
    }
    return { status: response.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

async function checkUnauthorized(path, checkName) {
  try {
    const response = await fetch(`${BASE_URL}${path}`, {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json" },
    });
    checks[checkName] = response.status === 401;
    await response.arrayBuffer();
  } catch {
    checks[checkName] = false;
  }
}

function hasAccountStructure(body) {
  return Boolean(
    body &&
    typeof body.tier === "string" &&
    body.tier.length > 0 &&
    typeof body.pointsBalance === "string" &&
    /^\d+$/.test(body.pointsBalance)
  );
}

function hasTransactionsStructure(body) {
  return Boolean(
    body &&
    Array.isArray(body.transactions) &&
    Number.isInteger(body.limit) &&
    body.limit >= 1 &&
    body.limit <= 100 &&
    Number.isInteger(body.offset) &&
    body.offset >= 0 &&
    body.offset <= 100_000 &&
    body.transactions.every((transaction) =>
      transaction &&
      UUID_PATTERN.test(transaction.transactionId) &&
      ["earn", "redeem", "refund", "adjustment"].includes(transaction.transactionType) &&
      typeof transaction.pointsDelta === "string" &&
      /^-?\d+$/.test(transaction.pointsDelta) &&
      transaction.pointsDelta !== "0" &&
      (transaction.redemptionId === null || UUID_PATTERN.test(transaction.redemptionId)) &&
      (transaction.campaignClaimId === null || UUID_PATTERN.test(transaction.campaignClaimId)) &&
      typeof transaction.createdAt === "string" &&
      Number.isFinite(Date.parse(transaction.createdAt))
    )
  );
}

function hasRewardsStructure(body) {
  return Boolean(
    body &&
    Array.isArray(body.rewards) &&
    body.rewards.every((reward) =>
      reward &&
      UUID_PATTERN.test(reward.rewardId) &&
      typeof reward.name === "string" &&
      typeof reward.pointsCost === "string" &&
      /^\d+$/.test(reward.pointsCost) &&
      BigInt(reward.pointsCost) > 0n
    )
  );
}

async function run() {
  let password = "";
  try {
    password = await readPasswordFromStdin();
    if (password) {
      const login = await fetchJson("/api/auth/guest/login", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ email: "guest@example.test", password }),
      });
      password = "";

      checks["Guest login returns HTTP 200"] = login.status === 200;
      const token = login.body?.accessToken;
      checks["Guest login response has expected structure"] = Boolean(
        typeof token === "string" &&
        login.body.tokenType === "Bearer" &&
        login.body.expiresIn === 1800 &&
        typeof login.body.expiresAt === "string" &&
        Number.isFinite(Date.parse(login.body.expiresAt))
      );

      if (typeof token === "string") {
        const headers = {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        };
        const account = await fetchJson("/api/loyalty/account", { headers });
        checks["Loyalty account returns HTTP 200"] = account.status === 200;
        checks["Loyalty account response has expected structure"] =
          hasAccountStructure(account.body);

        const transactions = await fetchJson("/api/loyalty/transactions", { headers });
        checks["Transactions return HTTP 200"] = transactions.status === 200;
        checks["Transactions response has expected structure"] =
          hasTransactionsStructure(transactions.body);

        const rewards = await fetchJson("/api/rewards", { headers });
        checks["Rewards return HTTP 200"] = rewards.status === 200;
        checks["Rewards response has expected structure"] =
          hasRewardsStructure(rewards.body);
      }
    }
  } catch {
    // Only fixed PASS/FAIL checks are written to stdout.
  } finally {
    password = "";
    await Promise.all([
      checkUnauthorized("/api/loyalty/account", "Account rejects unauthenticated requests"),
      checkUnauthorized("/api/loyalty/transactions", "Transactions reject unauthenticated requests"),
      checkUnauthorized("/api/rewards", "Rewards reject unauthenticated requests"),
    ]);
    for (const [name, passed] of Object.entries(checks)) {
      console.log(`${name}: ${passed ? "PASS" : "FAIL"}`);
    }
    if (Object.values(checks).some((passed) => !passed)) process.exitCode = 1;
  }
}

run();
