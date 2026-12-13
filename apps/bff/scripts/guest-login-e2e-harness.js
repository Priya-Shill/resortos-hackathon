const { requireGuestAuth } = require("../src/middleware/requireGuestAuth");

const LOGIN_URL = "http://localhost:3000/api/auth/guest/login";
const EXPECTED_GUEST_ID = "e30736e2-9302-4d4e-aa5a-06b386966e76";
const checks = {
  "Login returns HTTP 200": false,
  "Login response has expected structure": false,
  "JWT lifetime is 1800 seconds": false,
  "Actual guest auth middleware accepts JWT": false,
  "Middleware sets expected guest ID": false,
  "Incorrect password is rejected": false,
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

async function verifyMiddleware(accessToken) {
  const request = {
    get(name) {
      return name.toLowerCase() === "authorization"
        ? `Bearer ${accessToken}`
        : undefined;
    },
  };
  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json() {
      return this;
    },
  };
  let nextCalled = false;

  await requireGuestAuth()(request, response, () => {
    nextCalled = true;
  });

  return {
    accepted: nextCalled && response.statusCode === 200,
    guestId: request.auth?.guestId,
  };
}

async function run() {
  let password = "";
  try {
    password = await readPasswordFromStdin();
    if (!password) return;

    const loginResponse = await fetch(LOGIN_URL, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "guest@example.test", password }),
    });
    checks["Login returns HTTP 200"] = loginResponse.status === 200;

    let loginBody = null;
    try {
      loginBody = await loginResponse.json();
    } catch {
      // Keep failure output limited to PASS/FAIL checks.
    }

    checks["Login response has expected structure"] = Boolean(
      loginBody &&
      typeof loginBody.accessToken === "string" &&
      loginBody.tokenType === "Bearer" &&
      loginBody.expiresIn === 1800 &&
      typeof loginBody.expiresAt === "string"
    );

    if (typeof loginBody?.accessToken === "string") {
      try {
        const payload = JSON.parse(
          Buffer.from(loginBody.accessToken.split(".")[1], "base64url").toString("utf8")
        );
        checks["JWT lifetime is 1800 seconds"] =
          Number.isInteger(payload.iat) &&
          Number.isInteger(payload.exp) &&
          payload.exp - payload.iat === 1800;
      } catch {
        // Middleware verification below is the signature and claims check.
      }

      try {
        const result = await verifyMiddleware(loginBody.accessToken);
        checks["Actual guest auth middleware accepts JWT"] = result.accepted;
        checks["Middleware sets expected guest ID"] =
          result.guestId === EXPECTED_GUEST_ID;
      } catch {
        // Keep failure output limited to PASS/FAIL checks.
      }
    }

    password = "";
    const wrongPasswordResponse = await fetch(LOGIN_URL, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "guest@example.test",
        password: "__RESORTOS_INVALID_TEST_PASSWORD__",
      }),
    });
    checks["Incorrect password is rejected"] = wrongPasswordResponse.status === 401;
    await wrongPasswordResponse.arrayBuffer();
  } catch {
    // Keep failure output limited to PASS/FAIL checks.
  } finally {
    password = "";
    for (const [name, passed] of Object.entries(checks)) {
      console.log(`${name}: ${passed ? "PASS" : "FAIL"}`);
    }
  }
}

run();
