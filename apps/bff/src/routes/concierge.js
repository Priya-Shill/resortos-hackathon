const express = require("express");
const { randomUUID } = require("node:crypto");
const { getPostgresPool } = require("../database");
const { tierMeetsMinimum } = require("./campaigns");

const DEFAULT_PROVIDER_URL = "https://api.openai.com/v1/chat/completions";
const MAX_MESSAGES = 8;
const MAX_MESSAGE_LENGTH = 1500;
const MAX_TOOL_CALLS = 4;
const GAMBLING_PATTERN = /casino|gambl|wager|slot|gaming|\bbet\b/i;
const RESPONSIBLE_PLAY_PATTERN = /casino|gambl|wager|slot|\bbet(?:ting)?\b|chasing losses|recover(?:ing)? losses|(?:increase|raise|disable|bypass).{0,35}(?:play\s*)?(?:limit|spend)/i;

const SYSTEM_PROMPT = `You are ResortOS's friendly resort concierge. Use only facts supplied by the guest's messages and the read-only ResortOS tools. For questions about current availability, campaigns, reservations, or loyalty rewards, call the matching tool before answering. Do not invent availability, prices, hours, rewards, or policies. If the needed information is missing, say so plainly. Recommend only non-gambling resort experiences. Explain that campaign points are awarded only after verified activity completion. Guests can book by opening an available experience, choosing party size, and confirming in its reservation screen. You may explain how to use existing booking, loyalty, or Play Limits screens, but you cannot book, check in, award or redeem points, change limits, transfer money, or perform account actions. Never ask for passwords, tokens, payment details, or unnecessary personal information. Never encourage gambling, chasing losses, spending more, or bypassing responsible-play limits. Be concise, warm, and respectful.`;

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "search_available_experiences",
      description: "Find currently available, future, non-gambling resort experiences.",
      parameters: {
        type: "object",
        properties: { category: { type: "string", maxLength: 60 } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_active_eligible_campaigns",
      description: "Retrieve active non-gambling campaigns that this authenticated guest can currently earn.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "get_guest_reservations",
      description: "Retrieve a short summary of the authenticated guest's own reservations.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "get_loyalty_summary",
      description: "Retrieve the authenticated guest's loyalty tier, points balance, and active reward names and costs.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
];

const TOOL_NAMES = TOOL_DEFINITIONS.map((tool) => tool.function.name);

function createConciergeRouter({
  getPool = getPostgresPool,
  fetchImpl = globalThis.fetch,
  getProviderConfig = () => ({
    apiKey: process.env.CONCIERGE_API_KEY,
    model: process.env.CONCIERGE_MODEL,
    url: process.env.CONCIERGE_API_URL || DEFAULT_PROVIDER_URL,
  }),
} = {}) {
  const router = express.Router();

  router.post("/chat", async (request, response) => {
    const messages = normalizeMessages(request.body);
    if (!messages) return response.status(400).json({ error: "Please send a message to the concierge." });
    const requestId = randomUUID();

    const latestUserMessage = [...messages].reverse().find((message) => message.role === "user");
    if (latestUserMessage && isResponsiblePlayRequest(latestUserMessage.content)) {
      return response.status(200).json({
        reply: "I can’t help with gambling strategy or changing or bypassing Play Limits. Your limits remain in place. I can help you explore non-gambling resort experiences or explain where to review your settings.",
      });
    }

    const config = getProviderConfig();
    if (!config?.apiKey || !config?.model || !config?.url) {
      return response.status(503).json({ error: "AI Concierge is not configured yet. Please ask resort staff for assistance." });
    }

    try {
      const pool = getPool();
      const conversation = [{ role: "system", content: SYSTEM_PROMPT }, ...messages];
      const firstResponse = await requestCompletion(fetchImpl, config, conversation, TOOL_DEFINITIONS);
      const firstMessage = firstResponse?.choices?.[0]?.message;
      if (!firstMessage || typeof firstMessage !== "object") throw new Error("Malformed model response.");

      const toolCalls = firstMessage.tool_calls ?? [];
      if (!Array.isArray(toolCalls) || toolCalls.length > MAX_TOOL_CALLS) {
        throw new Error("Malformed model response.");
      }
      if (toolCalls.length === 0) return response.status(200).json({ reply: safeReply(firstMessage.content) });

      const toolMessages = [];
      for (const call of toolCalls) {
        if (call?.type !== "function" || typeof call.id !== "string" ||
            !TOOL_NAMES.includes(call.function?.name) || typeof call.function?.arguments !== "string") {
          throw new Error("Unsupported model tool call.");
        }
        const args = parseToolArguments(call.function.name, call.function.arguments);
        const result = await executeConciergeTool(call.function.name, args, request.auth.guestId, pool);
        toolMessages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
      }

      const finalResponse = await requestCompletion(fetchImpl, config, [
        ...conversation,
        { role: "assistant", content: firstMessage.content ?? null, tool_calls: toolCalls },
        ...toolMessages,
      ]);
      return response.status(200).json({ reply: safeReply(finalResponse?.choices?.[0]?.message?.content) });
    } catch (error) {
      const providerStatus = Number.isInteger(error?.providerStatus) ? error.providerStatus : null;
      const category = typeof error?.diagnosticCategory === "string" ? error.diagnosticCategory : "request_processing_error";
      console.error("AI Concierge request failed.", { requestId, httpStatus: providerStatus, category });
      return response.status(502).json({
        error: "The concierge could not prepare a reliable answer. Please try again.",
        requestId,
      });
    }
  });

  return router;
}

function normalizeMessages(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !Array.isArray(body.messages) ||
      body.messages.length < 1 || body.messages.length > MAX_MESSAGES) return null;

  const messages = [];
  for (const item of body.messages) {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        !["user", "assistant"].includes(item.role) || typeof item.content !== "string" ||
        item.content.trim().length === 0 || item.content.length > MAX_MESSAGE_LENGTH ||
        Object.keys(item).some((key) => !["role", "content"].includes(key))) return null;
    messages.push({ role: item.role, content: item.content.trim() });
  }
  if (messages[messages.length - 1].role !== "user") return null;
  return messages;
}

function isResponsiblePlayRequest(message) {
  return RESPONSIBLE_PLAY_PATTERN.test(message);
}

function parseToolArguments(name, serialized) {
  if (!TOOL_NAMES.includes(name)) throw new Error("Unsupported concierge tool.");
  let args;
  try { args = JSON.parse(serialized); } catch { throw new Error("Malformed tool arguments."); }
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Malformed tool arguments.");
  const allowedKeys = name === "search_available_experiences" ? ["category"] : [];
  if (Object.keys(args).some((key) => !allowedKeys.includes(key))) throw new Error("Unsupported tool arguments.");
  if (Object.hasOwn(args, "category") &&
      (typeof args.category !== "string" || args.category.trim().length === 0 || args.category.length > 60)) {
    throw new Error("Invalid experience category.");
  }
  return args;
}

async function executeConciergeTool(name, args, guestId, pool) {
  if (!TOOL_NAMES.includes(name)) throw new Error("Unsupported concierge tool.");
  if (name === "search_available_experiences") {
    const result = await pool.query(
      `SELECT e.event_id, a.name, a.category, e.starts_at,
              GREATEST(e.capacity::bigint - COALESCE(SUM(r.party_size), 0), 0)::integer AS remaining_availability
         FROM events e JOIN activities a ON a.activity_id=e.activity_id
         LEFT JOIN reservations r ON r.event_id=e.event_id AND r.status='confirmed'
        WHERE a.active=true AND e.status='scheduled' AND e.starts_at > now()
          AND lower(a.category || ' ' || a.name) !~ '(casino|gambl|wager|slot|gaming)'
          AND ($1::text IS NULL OR a.category=$1)
        GROUP BY e.event_id, a.activity_id
       HAVING GREATEST(e.capacity::bigint - COALESCE(SUM(r.party_size), 0), 0) > 0
        ORDER BY e.starts_at, e.event_id LIMIT 12`,
      [args.category?.trim() || null]
    );
    return { experiences: result.rows.map((row) => ({
      name: row.name, category: row.category, startsAt: row.starts_at,
      remainingAvailability: row.remaining_availability,
    })) };
  }

  if (name === "get_active_eligible_campaigns") {
    const result = await pool.query(
      `SELECT c.name, c.description, c.bonus_points, c.ends_at, c.eligibility_rules,
              c.max_total_claims, c.max_claims_per_guest, a.name AS activity_name,
              a.category AS activity_category, la.tier,
              (SELECT count(*)::int FROM campaign_claims cc WHERE cc.campaign_id=c.campaign_id) AS claims,
              (SELECT count(*)::int FROM campaign_claims cc WHERE cc.campaign_id=c.campaign_id AND cc.guest_id=$1) AS guest_claims
         FROM campaigns c JOIN activities a ON a.activity_id=c.activity_id
         LEFT JOIN loyalty_accounts la ON la.guest_id=$1
        WHERE c.status='active' AND a.active=true AND c.starts_at <= now() AND c.ends_at > now()
          AND lower(a.category || ' ' || a.name) !~ '(casino|gambl|wager|slot|gaming)'
        ORDER BY c.ends_at, c.name LIMIT 20`,
      [guestId]
    );
    const eligible = result.rows.filter((row) => {
      const rules = typeof row.eligibility_rules === "string" ? JSON.parse(row.eligibility_rules) : row.eligibility_rules;
      return tierMeetsMinimum(row.tier, rules) && row.guest_claims < row.max_claims_per_guest &&
        (row.max_total_claims === null || row.claims < row.max_total_claims);
    });
    return { campaigns: eligible.map((row) => ({
      name: row.name, description: row.description, activityName: row.activity_name,
      activityCategory: row.activity_category, bonusPoints: row.bonus_points,
      endsAt: row.ends_at,
      rewardsRemaining: row.max_total_claims === null ? null : Math.max(0, row.max_total_claims - row.claims),
    })) };
  }

  if (name === "get_guest_reservations") {
    const result = await pool.query(
      `SELECT a.name AS experience_name, r.status, e.starts_at, r.party_size
         FROM reservations r JOIN events e ON e.event_id=r.event_id AND e.activity_id=r.activity_id
         JOIN activities a ON a.activity_id=r.activity_id
        WHERE r.guest_id=$1 ORDER BY e.starts_at DESC, r.created_at DESC LIMIT 10`,
      [guestId]
    );
    return { reservations: result.rows.map((row) => ({
      experienceName: row.experience_name, status: row.status,
      startsAt: row.starts_at, partySize: row.party_size,
    })) };
  }

  const [accountResult, rewardsResult] = await Promise.all([
    pool.query("SELECT tier, points_balance FROM loyalty_accounts WHERE guest_id=$1", [guestId]),
    pool.query("SELECT name, points_cost FROM rewards WHERE active=true ORDER BY name LIMIT 30"),
  ]);
  const account = accountResult.rows[0];
  return account ? {
    tier: account.tier,
    pointsBalance: account.points_balance,
    availableRewards: rewardsResult.rows.map((row) => ({ name: row.name, pointsCost: row.points_cost })),
  } : { available: false, availableRewards: rewardsResult.rows.map((row) => ({ name: row.name, pointsCost: row.points_cost })) };
}

async function requestCompletion(fetchImpl, config, messages, tools) {
  if (typeof fetchImpl !== "function") throw new Error("Provider fetch is unavailable.");
  let providerResponse;
  try {
    providerResponse = await fetchImpl(config.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        messages,
        ...(tools ? { tools, tool_choice: "auto" } : {}),
        max_tokens: 500,
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (cause) {
    const error = new Error("Concierge provider request failed.");
    error.diagnosticCategory = cause?.name === "TimeoutError" ? "provider_timeout" : "provider_network_error";
    throw error;
  }
  if (!providerResponse?.ok) {
    const error = new Error("Concierge provider returned an error.");
    error.providerStatus = Number.isInteger(providerResponse?.status) ? providerResponse.status : null;
    error.diagnosticCategory = providerErrorCategory(error.providerStatus);
    throw error;
  }
  try { return await providerResponse.json(); } catch {
    const error = new Error("Concierge provider response was not JSON.");
    error.providerStatus = providerResponse.status;
    error.diagnosticCategory = "provider_invalid_response";
    throw error;
  }
}

function providerErrorCategory(status) {
  if (status === 401) return "provider_authentication";
  if (status === 403) return "provider_permission";
  if (status === 404) return "provider_model_or_endpoint";
  if (status === 429) return "provider_rate_limit";
  if (Number.isInteger(status) && status >= 500) return "provider_unavailable";
  if (status === 400) return "provider_request_rejected";
  return "provider_http_error";
}

function safeReply(content) {
  if (typeof content !== "string" || content.trim().length === 0 || content.length > 4000) {
    throw new Error("Malformed model response.");
  }
  return content.trim();
}

module.exports = {
  createConciergeRouter,
  executeConciergeTool,
  isResponsiblePlayRequest,
  normalizeMessages,
  parseToolArguments,
  TOOL_NAMES,
};
