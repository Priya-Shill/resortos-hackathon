const assert = require("node:assert/strict");
const test = require("node:test");
const {
  logStartupFailure,
  sanitizeStartupMessage,
  wrapStartupError,
} = require("../src/startupDiagnostics");

test("startup error logging includes stage and code while redacting credentials", () => {
  const env = {
    POSTGRES_URL: "postgresql://demo:db-password@localhost:5432/resortos",
    JWT_SECRET: "private-jwt-secret",
    RESORTOS_DEMO_GUEST_PASSWORD: "private-guest-password",
  };
  const rootCause = new Error(
    "connect failed for postgresql://demo:db-password@localhost:5432/resortos; password=db-password; JWT_SECRET=private-jwt-secret; Bearer eyJhbGci.eyJzdWI.abc123"
  );
  rootCause.code = "ECONNREFUSED";
  const startupError = wrapStartupError("database connection", rootCause);
  const messages = [];

  logStartupFailure("database connection", startupError, {
    error(message) {
      messages.push(message);
    },
  }, env);

  assert.equal(startupError.cause, rootCause);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /stage: database connection/);
  assert.match(messages[0], /code: ECONNREFUSED/);
  assert.match(messages[0], /connect failed/);
  assert.doesNotMatch(messages[0], /db-password|private-jwt-secret|private-guest-password|eyJhbGci/);
  assert.match(messages[0], /REDACTED/);
});

test("startup error sanitizer redacts URLs and credential assignments", () => {
  const message = sanitizeStartupMessage(
    "failed mongodb://guest:pw@host/db, token=abc123, api_key: xyz"
  );

  assert.doesNotMatch(message, /mongodb:\/\/|guest:pw|token=abc123|api_key: xyz/);
  assert.match(message, /REDACTED/);
});
