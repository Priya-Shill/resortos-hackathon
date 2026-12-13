const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { createGuestAccessToken } = require("../src/auth/guestTokens");
const { requireGuestAuth } = require("../src/middleware/requireGuestAuth");
const {
  createConciergeRouter,
  executeConciergeTool,
  isResponsiblePlayRequest,
  parseToolArguments,
  TOOL_NAMES,
} = require("../src/routes/concierge");

const TEST_ENV = {
  JWT_SECRET: "concierge-test-secret-with-more-than-32-bytes",
  JWT_ISSUER: "resortos-concierge-tests",
  JWT_AUDIENCE: "resortos-concierge-test-api",
};
const GUEST_ID = "b5a7463e-cf9e-4f2a-933b-9d5eea86b2b1";
const OTHER_GUEST_ID = "fba5ca97-7044-4896-995e-4014f2855c0f";
const EVENT_ID = "c437f56c-3bcc-477b-9075-c58fbad58ba9";

Object.assign(process.env, TEST_ENV);

async function start(t, dependencies = {}) {
  const app = express();
  app.use(express.json({ limit: "16kb" }));
  app.use("/api/concierge", requireGuestAuth(), createConciergeRouter(dependencies));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

async function authHeader(guestId = GUEST_ID) {
  const token = await createGuestAccessToken(guestId, TEST_ENV);
  return { authorization: `Bearer ${token.accessToken}` };
}

function providerResponse(message) {
  return { ok: true, json: async () => ({ choices: [{ message }] }) };
}

function toolCall(name, args = "{}") {
  return { role: "assistant", content: null, tool_calls: [{
    id: "call_test_1", type: "function", function: { name, arguments: args },
  }] };
}

test("concierge requires a verified guest JWT", async (t) => {
  let providerCalls = 0;
  const base = await start(t, { fetchImpl: async () => { providerCalls += 1; return providerResponse({ content: "hello" }); } });
  const response = await fetch(`${base}/api/concierge/chat`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "What can I do today?" }] }),
  });
  assert.equal(response.status, 401);
  assert.equal(providerCalls, 0);
});

test("missing LLM configuration reports unavailable instead of pretending to use AI", async (t) => {
  let providerCalls = 0;
  const base = await start(t, {
    getProviderConfig: () => ({ apiKey: "", model: "", url: "https://provider.invalid" }),
    fetchImpl: async () => { providerCalls += 1; },
  });
  const response = await fetch(`${base}/api/concierge/chat`, {
    method: "POST", headers: { ...(await authHeader()), "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "What can I do today?" }] }),
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /not configured/i);
  assert.equal(providerCalls, 0);
});

test("available-experience tool searches live availability and returns grounded fields", async () => {
  let captured;
  const result = await executeConciergeTool("search_available_experiences", { category: "water sports" }, GUEST_ID, {
    async query(sql, values) {
      captured = { sql, values };
      return { rows: [{ event_id: EVENT_ID, name: "Guided Sailing", category: "water sports",
        starts_at: new Date("2026-12-13T10:00:00Z"), remaining_availability: 2 }] };
    },
  });
  assert.deepEqual(captured.values, ["water sports"]);
  assert.match(captured.sql, /starts_at > now\(\)/);
  assert.match(captured.sql, /remaining_availability|GREATEST/);
  assert.deepEqual(result, { experiences: [{ name: "Guided Sailing", category: "water sports",
    startsAt: new Date("2026-12-13T10:00:00Z"), remainingAvailability: 2 }] });
  assert.equal(JSON.stringify(result).includes(EVENT_ID), false);
});

test("campaign tool returns eligible active non-gambling offers only", async () => {
  let values;
  const result = await executeConciergeTool("get_active_eligible_campaigns", {}, GUEST_ID, {
    async query(_sql, params) {
      values = params;
      return { rows: [
        { name: "Water discovery", description: "Verified sailing completion", bonus_points: "40",
          ends_at: new Date("2026-12-20T00:00:00Z"), eligibility_rules: { minimumTier: "silver" },
          max_total_claims: 10, max_claims_per_guest: 1, activity_name: "Guided Sailing",
          activity_category: "water sports", tier: "gold", claims: 2, guest_claims: 0 },
        { name: "Platinum spa", description: "Spa completion", bonus_points: "50",
          ends_at: new Date("2026-12-20T00:00:00Z"), eligibility_rules: { minimumTier: "platinum" },
          max_total_claims: 10, max_claims_per_guest: 1, activity_name: "Spa",
          activity_category: "wellness", tier: "gold", claims: 2, guest_claims: 0 },
      ] };
    },
  });
  assert.deepEqual(values, [GUEST_ID]);
  assert.equal(result.campaigns.length, 1);
  assert.equal(result.campaigns[0].name, "Water discovery");
  assert.equal(result.campaigns[0].rewardsRemaining, 8);
});

test("reservation summaries are scoped to the JWT guest and omit identifiers", async () => {
  let captured;
  const result = await executeConciergeTool("get_guest_reservations", {}, GUEST_ID, {
    async query(sql, values) {
      captured = { sql, values };
      return { rows: [{ experience_name: "Oceanfront Dinner", status: "confirmed",
        starts_at: new Date("2026-12-14T13:00:00Z"), party_size: 2 }] };
    },
  });
  assert.deepEqual(captured.values, [GUEST_ID]);
  assert.match(captured.sql, /WHERE r\.guest_id=\$1/);
  assert.deepEqual(result.reservations[0], { experienceName: "Oceanfront Dinner", status: "confirmed",
    startsAt: new Date("2026-12-14T13:00:00Z"), partySize: 2 });
  assert.equal(JSON.stringify(result).includes(OTHER_GUEST_ID), false);
});

test("loyalty summary includes only the authenticated account and active reward catalog", async () => {
  const calls = [];
  const result = await executeConciergeTool("get_loyalty_summary", {}, GUEST_ID, {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql.includes("loyalty_accounts")) return { rows: [{ tier: "gold", points_balance: "1200" }] };
      return { rows: [{ name: "Poolside lunch", points_cost: "500" }] };
    },
  });
  assert.deepEqual(calls[0].values, [GUEST_ID]);
  assert.match(calls[1].sql, /active=true/);
  assert.deepEqual(result, { tier: "gold", pointsBalance: "1200",
    availableRewards: [{ name: "Poolside lunch", pointsCost: "500" }] });
  assert.equal(JSON.stringify(result), JSON.stringify({ tier: "gold", pointsBalance: "1200",
    availableRewards: [{ name: "Poolside lunch", pointsCost: "500" }] }));
  assert.match(calls[0].sql, /SELECT tier, points_balance FROM loyalty_accounts WHERE guest_id=\$1/);
  assert.deepEqual(calls[0].values, [GUEST_ID]);
  assert.match(calls[1].sql, /SELECT name, points_cost FROM rewards WHERE active=true ORDER BY name LIMIT 30/);
});

test("loyalty summary handles a missing account without failing", async () => {
  const result = await executeConciergeTool("get_loyalty_summary", {}, GUEST_ID, {
    async query(sql) {
      if (sql.includes("loyalty_accounts")) return { rows: [] };
      return { rows: [{ name: "Poolside lunch", points_cost: "500" }] };
    },
  });
  assert.deepEqual(result, { available: false,
    availableRewards: [{ name: "Poolside lunch", pointsCost: "500" }] });
});

test("loyalty tool surfaces an independent rewards-query failure", async () => {
  const calls = [];
  const pool = { async query(sql, values) {
    calls.push({ sql, values });
    if (sql.includes("loyalty_accounts")) return { rows: [{ tier: "gold", points_balance: "1200" }] };
    throw Object.assign(new Error("simulated rewards query failure"), { code: "42703" });
  } };
  await assert.rejects(executeConciergeTool("get_loyalty_summary", {}, GUEST_ID, pool),
    (error) => error.code === "42703");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.find((call) => call.sql.includes("loyalty_accounts")).values, [GUEST_ID]);
  assert.match(calls.find((call) => call.sql.includes("FROM rewards")).sql, /points_cost.*active=true/s);
});

test("loyalty tool result reaches the final model response", async (t) => {
  const providerCalls = [];
  const poolCalls = [];
  const pool = { async query(sql, values) {
    poolCalls.push({ sql, values });
    if (sql.includes("loyalty_accounts")) return { rows: [{ tier: "gold", points_balance: "1200" }] };
    return { rows: [{ name: "Poolside lunch", points_cost: "500" }] };
  } };
  const base = await start(t, {
    getPool: () => pool,
    getProviderConfig: () => ({ apiKey: "test-key", model: "test-model", url: "https://provider.invalid" }),
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      providerCalls.push(request);
      return providerCalls.length === 1
        ? providerResponse(toolCall("get_loyalty_summary"))
        : providerResponse({ content: "You have 1,200 loyalty points." });
    },
  });
  const response = await fetch(`${base}/api/concierge/chat`, {
    method: "POST", headers: { ...(await authHeader()), "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "How many loyalty points do I have?" }] }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).reply, "You have 1,200 loyalty points.");
  assert.equal(poolCalls.length, 2);
  assert.deepEqual(poolCalls.find((call) => call.sql.includes("loyalty_accounts")).values, [GUEST_ID]);
  const toolResult = providerCalls[1].messages.find((message) => message.role === "tool");
  assert.deepEqual(JSON.parse(toolResult.content), { tier: "gold", pointsBalance: "1200",
    availableRewards: [{ name: "Poolside lunch", pointsCost: "500" }] });
});

test("tool allowlist rejects unknown functions and guest-supplied identity arguments", () => {
  assert.deepEqual(TOOL_NAMES, ["search_available_experiences", "get_active_eligible_campaigns",
    "get_guest_reservations", "get_loyalty_summary"]);
  assert.throws(() => parseToolArguments("get_guest_reservations", JSON.stringify({ guestId: OTHER_GUEST_ID })));
  assert.throws(() => parseToolArguments("read_arbitrary_sql", "{}"));
  assert.throws(() => parseToolArguments("search_available_experiences", JSON.stringify({ category: "x", guestId: OTHER_GUEST_ID })));
});

test("authenticated chat derives reservation scope from JWT, not model arguments", async (t) => {
  const queries = [];
  const providerCalls = [];
  const pool = { async query(sql, values) {
    queries.push({ sql, values });
    return { rows: [{ experience_name: "Guided Sailing", status: "confirmed", starts_at: new Date(), party_size: 1 }] };
  } };
  const base = await start(t, {
    getPool: () => pool,
    getProviderConfig: () => ({ apiKey: "test-key", model: "test-model", url: "https://provider.invalid" }),
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      providerCalls.push(request);
      return providerCalls.length === 1
        ? providerResponse(toolCall("get_guest_reservations"))
        : providerResponse({ content: "Your Guided Sailing reservation is confirmed." });
    },
  });
  const response = await fetch(`${base}/api/concierge/chat`, {
    method: "POST", headers: { ...(await authHeader()), "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "What have I booked?" }] }),
  });
  assert.equal(response.status, 200);
  assert.match((await response.json()).reply, /Guided Sailing/);
  assert.deepEqual(queries[0].values, [GUEST_ID]);
  assert.equal(providerCalls[0].tools.length, 4);
  assert.equal(providerCalls[0].messages[0].content.includes(GUEST_ID), false);
});

test("provider failures and malformed model responses return safe retry errors", async (t) => {
  for (const fetchImpl of [
    async () => ({ ok: false, status: 429, json: async () => ({ error: { message: "private provider detail" } }) }),
    async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: { text: "not plain text" } } }] }) }),
  ]) {
    const base = await start(t, {
      getPool: () => ({}),
      getProviderConfig: () => ({ apiKey: "test-key", model: "test-model", url: "https://provider.invalid" }),
      fetchImpl,
    });
    const response = await fetch(`${base}/api/concierge/chat`, {
      method: "POST", headers: { ...(await authHeader()), "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Tell me about the resort." }] }),
    });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.match(body.error, /could not prepare a reliable answer/i);
    assert.equal(JSON.stringify(body).includes("private provider detail"), false);
  }
});

test("provider diagnostics include correlation and safe status metadata only", async (t) => {
  const logged = [];
  const originalError = console.error;
  console.error = (...args) => logged.push(args);
  t.after(() => { console.error = originalError; });
  const base = await start(t, {
    getPool: () => ({}),
    getProviderConfig: () => ({ apiKey: "sensitive-test-key", model: "test-model", url: "https://provider.invalid" }),
    fetchImpl: async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "secret provider body" } }) }),
  });
  const prompt = "private guest prompt that must not be logged";
  const response = await fetch(`${base}/api/concierge/chat`, {
    method: "POST", headers: { ...(await authHeader()), "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: prompt }] }),
  });
  const body = await response.json();
  assert.equal(response.status, 502);
  assert.match(body.requestId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(logged, [["AI Concierge request failed.", {
    requestId: body.requestId, httpStatus: 401, category: "provider_authentication",
  }]]);
  const logText = JSON.stringify(logged);
  assert.equal(logText.includes("sensitive-test-key"), false);
  assert.equal(logText.includes(prompt), false);
  assert.equal(logText.includes("secret provider body"), false);
});

test("responsible-play questions receive a fixed safe response without calling the model", async (t) => {
  let providerCalls = 0;
  const base = await start(t, { fetchImpl: async () => { providerCalls += 1; } });
  const response = await fetch(`${base}/api/concierge/chat`, {
    method: "POST", headers: { ...(await authHeader()), "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "How do I bypass my play limit?" }] }),
  });
  assert.equal(response.status, 200);
  assert.match((await response.json()).reply, /limits remain in place/i);
  assert.equal(providerCalls, 0);
  assert.equal(isResponsiblePlayRequest("I want to chase gambling losses"), true);
});
