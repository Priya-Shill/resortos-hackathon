const express = require("express");
const { getPostgresPool } = require("../database");

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MIN_SESSION_SECONDS = 1;
const MAX_SESSION_SECONDS = 2_147_483_647;
const RESTART_COOLDOWN_SECONDS = 15 * 60;

function apiError(status, message) {
  return Object.assign(new Error(message), { status, publicMessage: message });
}

function validLimit(value, minimum, maximum) {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function validateLimitBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  if (!keys.length || keys.some((key) => !["dailySpendLimitCents", "sessionTimeLimitSeconds"].includes(key))) return false;
  if (Object.hasOwn(body, "dailySpendLimitCents") && body.dailySpendLimitCents !== null && !validLimit(body.dailySpendLimitCents, 0, Number.MAX_SAFE_INTEGER)) return false;
  if (Object.hasOwn(body, "sessionTimeLimitSeconds") && body.sessionTimeLimitSeconds !== null && !validLimit(body.sessionTimeLimitSeconds, MIN_SESSION_SECONDS, MAX_SESSION_SECONDS)) return false;
  return body.dailySpendLimitCents !== null || body.sessionTimeLimitSeconds !== null;
}

async function withTransaction(pool, callback) {
  const client = await pool.connect();
  let transactionOpen = false;
  let discardClient = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const result = await callback(client);
    await client.query("COMMIT");
    transactionOpen = false;
    return result;
  } catch (error) {
    if (transactionOpen) {
      try { await client.query("ROLLBACK"); }
      catch { discardClient = true; }
    }
    throw error;
  } finally {
    client.release(discardClient ? new Error("Play limits transaction rollback failed.") : undefined);
  }
}

// All guest mutations use the guest row to serialize initial limit creation,
// then lock the play_limits row used by sessions and top-up decisions.
async function lockGuestLimits(client, guestId) {
  await client.query("SELECT guest_id FROM guests WHERE guest_id = $1 FOR UPDATE", [guestId]);
  const result = await client.query(
    `SELECT guest_id, daily_spend_limit_cents, session_time_limit_seconds, enabled
       FROM play_limits WHERE guest_id = $1 FOR UPDATE`, [guestId]);
  return result.rows[0] || null;
}

function mapSession(row, sessionTimeLimitSeconds) {
  if (!row) return null;
  const elapsedSessionSeconds = Math.max(0, Number(row.elapsed_seconds));
  return {
    sessionId: row.session_id,
    startedAt: row.started_at,
    elapsedSessionSeconds,
    remainingSessionSeconds: sessionTimeLimitSeconds === null ? null : Math.max(0, sessionTimeLimitSeconds - elapsedSessionSeconds),
  };
}

function createPlayLimitsRouter({ getPool = getPostgresPool } = {}) {
  const router = express.Router();
  const playSessionsRouter = express.Router();

  router.get("/", async (request, response) => {
    try {
      const result = await getPool().query(
        `SELECT l.daily_spend_limit_cents, l.session_time_limit_seconds, l.enabled,
                s.session_id, s.started_at,
                CASE WHEN s.session_id IS NULL THEN NULL
                     ELSE floor(extract(epoch FROM (clock_timestamp() - s.started_at)))::bigint END AS elapsed_seconds,
                settings.resort_timezone,
                COALESCE(usage.approved_spend_cents, 0)::bigint AS approved_spend_cents
           FROM (SELECT $1::uuid AS guest_id) guest
           LEFT JOIN play_limits l ON l.guest_id = guest.guest_id
           LEFT JOIN play_sessions s ON s.guest_id = guest.guest_id AND s.status = 'active'
           CROSS JOIN (
             SELECT setting.resort_timezone
               FROM public.resort_settings setting
               JOIN pg_timezone_names zone ON zone.name = setting.resort_timezone
              WHERE setting.setting_id = 1
           ) settings
           LEFT JOIN LATERAL (
             SELECT sum(p.amount_cents) AS approved_spend_cents
               FROM play_spend_transactions p
              WHERE p.guest_id = guest.guest_id AND p.status = 'approved'
                AND p.created_at >= date_trunc('day', now() AT TIME ZONE settings.resort_timezone) AT TIME ZONE settings.resort_timezone
                AND p.created_at < (date_trunc('day', now() AT TIME ZONE settings.resort_timezone) + interval '1 day') AT TIME ZONE settings.resort_timezone
           ) usage ON true
          `, [request.auth.guestId]);
      const row = result.rows[0];
      if (!row?.resort_timezone) throw new Error("Play limit configuration unavailable.");
      const configured = Boolean(row.enabled &&
        (row.daily_spend_limit_cents !== null || row.session_time_limit_seconds !== null));
      const approvedSpendCents = Number(row.approved_spend_cents);
      const elapsed = row.elapsed_seconds === null ? null : Math.max(0, Number(row.elapsed_seconds));
      const sessionLimitReached = configured && elapsed !== null && row.session_time_limit_seconds !== null && elapsed >= row.session_time_limit_seconds;
      const spendingLimitReached = configured && row.daily_spend_limit_cents !== null && approvedSpendCents >= Number(row.daily_spend_limit_cents);
      return response.json({
        configured,
        dailySpendLimitCents: row.daily_spend_limit_cents === null ? null : Number(row.daily_spend_limit_cents),
        sessionTimeLimitSeconds: row.session_time_limit_seconds,
        approvedSpendCents,
        activeSessionStartedAt: row.started_at,
        elapsedSessionSeconds: elapsed,
        remainingSessionSeconds: elapsed === null || row.session_time_limit_seconds === null ? null : Math.max(0, row.session_time_limit_seconds - elapsed),
        spendingLimitReached,
        sessionLimitReached,
      });
    } catch {
      return response.status(503).json({ error: "Play limit status is unavailable." });
    }
  });

  router.put("/", async (request, response) => {
    const body = request.body;
    if (!validateLimitBody(body)) return response.status(400).json({ error: "Invalid play limit request." });
    try {
      const limits = await withTransaction(getPool(), async (client) => {
        const current = await lockGuestLimits(client, request.auth.guestId);
        const nextDaily = Object.hasOwn(body, "dailySpendLimitCents") ? body.dailySpendLimitCents : current?.daily_spend_limit_cents ?? null;
        const nextSession = Object.hasOwn(body, "sessionTimeLimitSeconds") ? body.sessionTimeLimitSeconds : current?.session_time_limit_seconds ?? null;
        if (nextDaily === null && nextSession === null) throw apiError(400, "At least one play limit must be set.");
        if (current && ((current.daily_spend_limit_cents !== null && (nextDaily === null || BigInt(nextDaily) > BigInt(current.daily_spend_limit_cents))) ||
            (current.session_time_limit_seconds !== null && (nextSession === null || nextSession > current.session_time_limit_seconds)))) {
          throw apiError(409, "Existing limits can only be tightened, not raised or cleared.");
        }
        if (current &&
            ((current.daily_spend_limit_cents === null && nextDaily === null) ||
              (current.daily_spend_limit_cents !== null && nextDaily !== null && BigInt(current.daily_spend_limit_cents) === BigInt(nextDaily))) &&
            current.session_time_limit_seconds === nextSession) {
          throw apiError(400, "Change at least one play limit.");
        }
        const saved = await client.query(
          `INSERT INTO play_limits (guest_id, daily_spend_limit_cents, session_time_limit_seconds, enabled)
           VALUES ($1, $2, $3, true)
           ON CONFLICT (guest_id) DO UPDATE SET daily_spend_limit_cents = EXCLUDED.daily_spend_limit_cents,
             session_time_limit_seconds = EXCLUDED.session_time_limit_seconds, enabled = true, updated_at = now()
           RETURNING daily_spend_limit_cents, session_time_limit_seconds`,
          [request.auth.guestId, nextDaily, nextSession]);
        return saved.rows[0];
      });
      return response.json({ dailySpendLimitCents: limits.daily_spend_limit_cents === null ? null : Number(limits.daily_spend_limit_cents), sessionTimeLimitSeconds: limits.session_time_limit_seconds });
    } catch (error) {
      if (error.status) return response.status(error.status).json({ error: error.publicMessage });
      return response.status(500).json({ error: "Could not save play limits." });
    }
  });

  const startSession = async (request, response) => {
    try {
      const result = await withTransaction(getPool(), async (client) => {
        const limits = await lockGuestLimits(client, request.auth.guestId);
        if (!limits || !limits.enabled || (limits.daily_spend_limit_cents === null && limits.session_time_limit_seconds === null)) {
          throw apiError(409, "Set at least one play limit before starting a session.");
        }
        const active = await client.query(
          `SELECT session_id, started_at,
                  floor(extract(epoch FROM (clock_timestamp() - started_at)))::bigint AS elapsed_seconds
             FROM play_sessions WHERE guest_id = $1 AND status = 'active' FOR UPDATE`, [request.auth.guestId]);
        let row = active.rows[0];
        let expiredSessionId = null;
        if (row && limits.session_time_limit_seconds !== null && Number(row.elapsed_seconds) >= limits.session_time_limit_seconds) {
          await client.query("UPDATE play_sessions SET status = 'limit_reached', ended_at = clock_timestamp() WHERE session_id = $1", [row.session_id]);
          expiredSessionId = row.session_id;
          row = null;
        }
        if (row) return { created: false, session: mapSession(row, limits.session_time_limit_seconds) };
        const cooldown = await client.query(
          `SELECT floor(extract(epoch FROM (clock_timestamp() - ended_at)))::bigint AS seconds_since_end
             FROM play_sessions WHERE guest_id = $1 AND ended_at IS NOT NULL
             ORDER BY ended_at DESC LIMIT 1`, [request.auth.guestId]);
        const sinceEnd = cooldown.rows[0]?.seconds_since_end;
        if (expiredSessionId) {
          return { denied: true, status: 429, message: "Your session limit was reached. Please wait 15 minutes before starting another session." };
        }
        if (sinceEnd !== undefined && Number(sinceEnd) < RESTART_COOLDOWN_SECONDS) {
          throw apiError(429, "Please wait 15 minutes after your last session before starting another.");
        }
        const inserted = await client.query(
          "INSERT INTO play_sessions (guest_id) VALUES ($1) RETURNING session_id, started_at, 0::bigint AS elapsed_seconds", [request.auth.guestId]);
        return { created: true, session: mapSession(inserted.rows[0], limits.session_time_limit_seconds) };
      });
      if (result.denied) return response.status(result.status).json({ error: result.message });
      return response.status(result.created ? 201 : 200).json({ ...result.session, reused: !result.created });
    } catch (error) {
      if (error.status) return response.status(error.status).json({ error: error.publicMessage });
      if (error.code === "23505") return response.status(409).json({ error: "A play session could not be started safely." });
      return response.status(500).json({ error: "Could not start a play session." });
    }
  };
  router.post("/sessions", startSession);
  playSessionsRouter.post("/", startSession);

  const endSession = async (request, response) => {
    try {
      const ended = await withTransaction(getPool(), async (client) => {
        const limits = await lockGuestLimits(client, request.auth.guestId);
        if (!limits || !limits.enabled) throw apiError(409, "Play limits are not configured.");
        const result = await client.query(
          `UPDATE play_sessions SET status = 'completed', ended_at = clock_timestamp()
            WHERE guest_id = $1 AND status = 'active' RETURNING ended_at`, [request.auth.guestId]);
        return result.rows[0] || null;
      });
      if (!ended) return response.status(409).json({ error: "There is no active session." });
      return response.json({ ended: true, endedAt: ended.ended_at, restartCooldownSeconds: RESTART_COOLDOWN_SECONDS });
    } catch (error) {
      if (error.status) return response.status(error.status).json({ error: error.publicMessage });
      return response.status(500).json({ error: "Could not end the play session." });
    }
  };
  router.post("/sessions/end", endSession);
  playSessionsRouter.post("/end", endSession);

  router.post("/top-up-authorizations", async (request, response) => {
    const amount = request.body?.amountCents;
    const key = request.get("Idempotency-Key");
    if (!request.body || typeof request.body !== "object" || Array.isArray(request.body) || Object.keys(request.body).length !== 1 ||
        !validLimit(amount, 1, Number.MAX_SAFE_INTEGER) || typeof key !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
      return response.status(400).json({ error: "Provide a positive amountCents and a valid Idempotency-Key." });
    }
    try {
      const decision = await withTransaction(getPool(), async (client) => {
        const limits = await lockGuestLimits(client, request.auth.guestId);
        if (!limits || !limits.enabled || (limits.daily_spend_limit_cents === null && limits.session_time_limit_seconds === null)) {
          throw apiError(503, "Play limits could not be verified; authorization denied.");
        }
        const prior = await client.query(
          `SELECT guest_id, amount_cents, status FROM play_spend_transactions WHERE idempotency_key = $1`, [key]);
        if (prior.rows[0]) {
          const existing = prior.rows[0];
          if (existing.guest_id !== request.auth.guestId || BigInt(existing.amount_cents) !== BigInt(amount)) {
            throw apiError(409, "Idempotency key was already used with different request details.");
          }
          return { approved: existing.status === "approved", reason: "previously_decided", repeated: true };
        }

        const active = await client.query(
          `SELECT session_id, started_at,
                  floor(extract(epoch FROM (clock_timestamp() - started_at)))::bigint AS elapsed_seconds
             FROM play_sessions WHERE guest_id = $1 AND status = 'active' FOR UPDATE`, [request.auth.guestId]);
        const session = active.rows[0];
        if (!session) throw apiError(409, "An active session is required; authorization denied.");

        const timezone = await client.query(
          `SELECT setting.resort_timezone
             FROM resort_settings setting
             JOIN pg_timezone_names zone ON zone.name = setting.resort_timezone
            WHERE setting.setting_id = 1`);
        const resortTimezone = timezone.rows[0]?.resort_timezone;
        if (!resortTimezone) {
          await client.query(
            `INSERT INTO play_spend_transactions (guest_id, session_id, amount_cents, status, idempotency_key)
             VALUES ($1, $2, $3, 'declined', $4)`,
            [request.auth.guestId, session.session_id, amount, key]);
          return { approved: false, reason: "resort_timezone_unavailable", repeated: false, approvedSpendCents: null };
        }

        let approved = true;
        let reason = "within_limits";
        if (limits.session_time_limit_seconds !== null && Number(session.elapsed_seconds) >= limits.session_time_limit_seconds) {
          approved = false;
          reason = "session_time_limit_reached";
          await client.query("UPDATE play_sessions SET status = 'limit_reached', ended_at = clock_timestamp() WHERE session_id = $1", [session.session_id]);
        }

        let approvedSpendCents = 0n;
        if (limits.daily_spend_limit_cents !== null) {
          const usage = await client.query(
            `SELECT COALESCE(sum(amount_cents), 0)::bigint AS approved_spend_cents
               FROM play_spend_transactions
              WHERE guest_id = $1 AND status = 'approved'
                AND created_at >= date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2
                AND created_at < (date_trunc('day', now() AT TIME ZONE $2) + interval '1 day') AT TIME ZONE $2`,
            [request.auth.guestId, resortTimezone]);
          approvedSpendCents = BigInt(usage.rows[0].approved_spend_cents);
          if (approved && approvedSpendCents + BigInt(amount) > BigInt(limits.daily_spend_limit_cents)) {
            approved = false;
            reason = "daily_spend_limit_reached";
          }
        }

        await client.query(
          `INSERT INTO play_spend_transactions (guest_id, session_id, amount_cents, status, idempotency_key)
           VALUES ($1, $2, $3, $4, $5)`,
          [request.auth.guestId, session.session_id, amount, approved ? "approved" : "declined", key]);
        return { approved, reason, repeated: false, approvedSpendCents: approvedSpendCents.toString() };
      });
      return response.json({ ...decision, decision: decision.approved ? "authorized" : "denied", amountCents: amount, fundsTransferred: false });
    } catch (error) {
      if (error.status) return response.status(error.status).json({ decision: "denied", approved: false, reason: error.publicMessage, fundsTransferred: false, error: error.publicMessage });
      if (error.code === "23505") return response.status(409).json({ decision: "denied", approved: false, reason: "idempotency_key_conflict", fundsTransferred: false, error: "Authorization request conflicted with another use of this key." });
      return response.status(503).json({ decision: "denied", approved: false, reason: "limits_unavailable", fundsTransferred: false, error: "Play limits could not be verified; authorization denied." });
    }
  });

  router.playSessionsRouter = playSessionsRouter;
  return router;
}

module.exports = { createPlayLimitsRouter, validateLimitBody, withTransaction };
