const express = require("express");
const { getPostgresPool } = require("../database");
const {
  RESERVATION_PASS_GRACE_SECONDS,
  hashReservationPass,
  verifyReservationPassToken,
} = require("../reservations/reservationPasses");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TIERS = ["standard", "silver", "gold", "platinum"];
const GAMBLING_PATTERN = /casino|gambl|wager|slot|gaming/i;

function apiError(status, message) {
  return { status, publicMessage: message };
}

function validRules(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 0 ||
    (keys.length === 1 && keys[0] === "minimumTier" && TIERS.includes(value.minimumTier));
}

function tierMeetsMinimum(tier, rules) {
  if (!rules.minimumTier) return true;
  return TIERS.indexOf(tier) >= TIERS.indexOf(rules.minimumTier) && TIERS.includes(tier);
}

function createOperatorCampaignRouter({ getPool = getPostgresPool, verifyPass = verifyReservationPassToken } = {}) {
  const router = express.Router();

  router.get("/activities", async (_request, response) => {
    try {
      const result = await getPool().query(
        `SELECT activity_id, name, category
           FROM activities
          WHERE active=true AND lower(category || ' ' || name) !~ '(casino|gambl|wager|slot|gaming)'
          ORDER BY name, activity_id`
      );
      return response.status(200).json({ activities: result.rows.map((row) => ({
        activityId: row.activity_id,
        name: row.name,
        category: row.category,
      })) });
    } catch {
      return response.status(500).json({ error: "Activities are temporarily unavailable." });
    }
  });

  router.post("/campaigns", async (request, response) => {
    const body = request.body;
    const allowed = ["activityId", "name", "description", "bonusPoints", "startsAt", "endsAt", "eligibilityRules", "maxTotalClaims", "maxClaimsPerGuest"];
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => !allowed.includes(key)) ||
        !UUID_PATTERN.test(body.activityId || "") ||
        typeof body.name !== "string" || body.name.trim().length < 1 || body.name.trim().length > 120 ||
        typeof body.description !== "string" || body.description.trim().length > 500 ||
        !Number.isSafeInteger(body.bonusPoints) || body.bonusPoints < 1 ||
        typeof body.startsAt !== "string" || typeof body.endsAt !== "string" ||
        !Number.isFinite(Date.parse(body.startsAt)) || !Number.isFinite(Date.parse(body.endsAt)) ||
        Date.parse(body.endsAt) <= Date.parse(body.startsAt) ||
        !validRules(body.eligibilityRules ?? {}) ||
        !(body.maxTotalClaims === undefined || body.maxTotalClaims === null || (Number.isSafeInteger(body.maxTotalClaims) && body.maxTotalClaims > 0)) ||
        !(body.maxClaimsPerGuest === undefined || (Number.isSafeInteger(body.maxClaimsPerGuest) && body.maxClaimsPerGuest > 0))) {
      return response.status(400).json({ error: "Invalid campaign details." });
    }

    try {
      const activity = await getPool().query(
        "SELECT activity_id, name, category FROM activities WHERE activity_id = $1 AND active = true",
        [body.activityId]
      );
      const found = activity.rows[0];
      if (!found) return response.status(404).json({ error: "Activity is unavailable." });
      if (GAMBLING_PATTERN.test(`${found.name} ${found.category}`)) {
        return response.status(400).json({ error: "Campaigns can only reward non-gambling resort activities." });
      }
      const result = await getPool().query(
        `INSERT INTO campaigns
           (operator_id, activity_id, name, description, bonus_points, starts_at, ends_at,
            eligibility_rules, max_total_claims, max_claims_per_guest, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,'draft')
         RETURNING campaign_id, activity_id, name, description, bonus_points, starts_at,
                   ends_at, eligibility_rules, max_total_claims, max_claims_per_guest, status, created_at`,
        [request.auth.operatorId, body.activityId, body.name.trim(), body.description.trim(),
          body.bonusPoints, body.startsAt, body.endsAt, JSON.stringify(body.eligibilityRules ?? {}),
          body.maxTotalClaims ?? null, body.maxClaimsPerGuest ?? 1]
      );
      return response.status(201).json({ campaign: mapCampaign(result.rows[0]) });
    } catch {
      return response.status(500).json({ error: "Campaign is temporarily unavailable." });
    }
  });

  router.get("/campaigns", async (request, response) => {
    try {
      const result = await getPool().query(
        `SELECT c.campaign_id, c.activity_id, a.name AS activity_name, a.category AS activity_category,
                c.name, c.description, c.bonus_points, c.starts_at, c.ends_at,
                c.eligibility_rules, c.max_total_claims, c.max_claims_per_guest, c.status,
                c.created_at,
                (SELECT count(*)::int FROM campaign_claims cc WHERE cc.campaign_id=c.campaign_id) AS claims,
                (SELECT count(*)::int FROM activity_completions ac
                  WHERE ac.activity_id=c.activity_id AND ac.completed_at >= c.starts_at AND ac.completed_at <= c.ends_at) AS verified_completions,
                CASE WHEN c.status='active' AND c.ends_at <= now() THEN 'ended' ELSE c.status END AS display_status
           FROM campaigns c JOIN activities a ON a.activity_id=c.activity_id
          WHERE c.operator_id=$1 ORDER BY c.created_at DESC, c.campaign_id`,
        [request.auth.operatorId]
      );
      return response.status(200).json({ campaigns: result.rows.map((row) => ({
        ...mapCampaign({ ...row, status: row.display_status }), activityName: row.activity_name,
        claims: row.claims, verifiedCompletions: row.verified_completions,
      })) });
    } catch {
      return response.status(500).json({ error: "Campaigns are temporarily unavailable." });
    }
  });

  router.patch("/campaigns/:campaignId/status", async (request, response) => {
    const { campaignId } = request.params;
    const status = request.body?.status;
    if (!UUID_PATTERN.test(campaignId) || !["active", "paused", "ended"].includes(status)) {
      return response.status(400).json({ error: "Invalid campaign status request." });
    }
    try {
      const result = await getPool().query(
        `UPDATE campaigns SET status=$3
          WHERE campaign_id=$1 AND operator_id=$2
            AND (status <> 'ended' OR $3 = 'ended')
            AND ( $3 <> 'active' OR ends_at > now() )
          RETURNING campaign_id, activity_id, name, description, bonus_points, starts_at,
                    ends_at, eligibility_rules, max_total_claims, max_claims_per_guest, status, created_at`,
        [campaignId, request.auth.operatorId, status]
      );
      if (!result.rows[0]) return response.status(404).json({ error: "Campaign is unavailable or has ended." });
      return response.status(200).json({ campaign: mapCampaign(result.rows[0]) });
    } catch {
      return response.status(500).json({ error: "Campaign status is temporarily unavailable." });
    }
  });

  router.get("/campaigns/:campaignId/analytics", async (request, response) => {
    const { campaignId } = request.params;
    if (!UUID_PATTERN.test(campaignId)) return response.status(400).json({ error: "Invalid campaign ID." });
    try {
      const result = await getPool().query(
        `SELECT c.campaign_id, c.max_total_claims,
                (SELECT count(*)::int FROM campaign_claims cl WHERE cl.campaign_id=c.campaign_id) AS claims,
                (SELECT COALESCE(sum(cl.points_awarded),0)::text FROM campaign_claims cl WHERE cl.campaign_id=c.campaign_id) AS points_awarded,
                (SELECT count(*)::int FROM activity_completions ac WHERE ac.activity_id=c.activity_id
                   AND ac.completed_at >= c.starts_at AND ac.completed_at <= c.ends_at) AS verified_completions
           FROM campaigns c WHERE c.campaign_id=$1 AND c.operator_id=$2`,
        [campaignId, request.auth.operatorId]
      );
      const row = result.rows[0];
      if (!row) return response.status(404).json({ error: "Campaign is unavailable." });
      const claims = Number(row.claims);
      return response.status(200).json({
        campaignId: row.campaign_id,
        claims,
        verifiedCompletions: Number(row.verified_completions),
        pointsAwarded: row.points_awarded,
        remainingRewards: row.max_total_claims === null ? null : Math.max(0, row.max_total_claims - claims),
      });
    } catch {
      return response.status(500).json({ error: "Campaign analytics are temporarily unavailable." });
    }
  });

  router.post("/reservations/check-in", async (request, response) => {
    const submittedToken = request.body?.passToken;
    if (typeof submittedToken !== "string") {
      return response.status(400).json({ error: "A valid reservation pass is required." });
    }
    // Pass tokens are opaque. Remove only pasted whitespace at their edges.
    const token = submittedToken.trim();
    if (token.length === 0 || token.length > 4096) {
      return response.status(400).json({ error: "A valid reservation pass is required." });
    }
    let pass;
    try {
      pass = await verifyPass(token);
    } catch {
      return response.status(400).json({ error: "Reservation pass is invalid or unavailable." });
    }
    try {
      const result = await checkInReservation(getPool(), pass, token, request.auth.operatorId);
      return response.status(200).json(result);
    } catch (error) {
      if (error?.status && error?.publicMessage) {
        return response.status(error.status).json({ error: error.publicMessage });
      }
      console.error("Operator reservation check-in failed.", {
        code: error?.code ?? null,
        constraint: error?.constraint ?? null,
      });
      return response.status(500).json({ error: "Reservation check-in is temporarily unavailable." });
    }
  });

  return router;
}

function createGuestCampaignRouter({ getPool = getPostgresPool } = {}) {
  const router = express.Router();
  router.get("/", async (request, response) => {
    try {
      const result = await getPool().query(
        `SELECT c.campaign_id, c.activity_id, a.name AS activity_name, a.category AS activity_category,
                c.name, c.description, c.bonus_points, c.starts_at, c.ends_at,
                c.eligibility_rules, c.max_total_claims, c.max_claims_per_guest, la.tier,
                (SELECT count(*)::int FROM campaign_claims cc WHERE cc.campaign_id=c.campaign_id) AS claims,
                (SELECT count(*)::int FROM campaign_claims cc WHERE cc.campaign_id=c.campaign_id AND cc.guest_id=$1) AS guest_claims
           FROM campaigns c JOIN activities a ON a.activity_id=c.activity_id
           LEFT JOIN loyalty_accounts la ON la.guest_id=$1
          WHERE c.status='active' AND a.active=true AND c.starts_at <= now() AND c.ends_at > now()
            AND lower(a.category || ' ' || a.name) !~ '(casino|gambl|wager|slot)'
          ORDER BY c.ends_at, c.name`,
        [request.auth.guestId]
      );
      const campaigns = result.rows.map((row) => {
        const rules = typeof row.eligibility_rules === "string" ? JSON.parse(row.eligibility_rules) : row.eligibility_rules;
        const remainingRewards = row.max_total_claims === null ? null : Math.max(0, row.max_total_claims - row.claims);
        const eligible = tierMeetsMinimum(row.tier, rules) &&
          row.guest_claims < row.max_claims_per_guest && remainingRewards !== 0;
        return {
          campaignId: row.campaign_id, activityId: row.activity_id,
          activityName: row.activity_name, activityCategory: row.activity_category,
          name: row.name, description: row.description, bonusPoints: row.bonus_points,
          startsAt: row.starts_at, endsAt: row.ends_at, eligibilityRules: rules,
          eligible, guestClaims: row.guest_claims, maxClaimsPerGuest: row.max_claims_per_guest,
          claimsRemaining: remainingRewards,
        };
      });
      return response.status(200).json({ campaigns });
    } catch {
      return response.status(500).json({ error: "Campaigns are temporarily unavailable." });
    }
  });

  router.get("/rewards", async (request, response) => {
    try {
      const result = await getPool().query(
        `SELECT cl.campaign_claim_id, cl.campaign_id, c.name AS campaign_name,
                cl.activity_id, a.name AS activity_name, cl.points_awarded,
                cl.verified_at, cl.created_at
           FROM campaign_claims cl JOIN campaigns c ON c.campaign_id=cl.campaign_id
           JOIN activities a ON a.activity_id=cl.activity_id
          WHERE cl.guest_id=$1 ORDER BY cl.created_at DESC, cl.campaign_claim_id DESC LIMIT 100`,
        [request.auth.guestId]
      );
      return response.status(200).json({ rewards: result.rows.map((row) => ({
        claimId: row.campaign_claim_id, campaignId: row.campaign_id,
        campaignName: row.campaign_name, activityId: row.activity_id,
        activityName: row.activity_name, pointsAwarded: row.points_awarded,
        verifiedAt: row.verified_at, createdAt: row.created_at,
      })) });
    } catch {
      return response.status(500).json({ error: "Campaign reward history is temporarily unavailable." });
    }
  });
  return router;
}

function mapCampaign(row) {
  return {
    campaignId: row.campaign_id,
    activityId: row.activity_id,
    name: row.name,
    description: row.description,
    bonusPoints: row.bonus_points,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    eligibilityRules: row.eligibility_rules,
    maxTotalClaims: row.max_total_claims,
    maxClaimsPerGuest: row.max_claims_per_guest,
    status: row.status,
    createdAt: row.created_at,
  };
}

async function checkInReservation(pool, pass, token, operatorId) {
  const client = await pool.connect();
  let transactionOpen = false;
  let discardClient = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const reservationResult = await client.query(
      `SELECT r.reservation_id, r.guest_id, r.activity_id, r.status,
              r.qr_pass_token_hash, r.completed_at, e.starts_at, e.ends_at,
              e.status AS event_status, a.name AS activity_name, a.category AS activity_category
         FROM reservations r JOIN events e ON e.event_id=r.event_id AND e.activity_id=r.activity_id
         JOIN activities a ON a.activity_id=r.activity_id
        WHERE r.reservation_id=$1 FOR UPDATE OF r,e`,
      [pass.reservationId]
    );
    const reservation = reservationResult.rows[0];
    if (!reservation || reservation.qr_pass_token_hash !== hashReservationPass(token)) {
      throw apiError(400, "Reservation pass is invalid or unavailable.");
    }
    const expiry = Math.floor((new Date(reservation.ends_at).getTime() + RESERVATION_PASS_GRACE_SECONDS * 1000) / 1000);
    if (pass.expiresAt !== expiry) throw apiError(400, "Reservation pass is invalid or unavailable.");
    if (reservation.status === "completed") {
      const existing = await client.query(
        `SELECT ac.completion_id, cl.campaign_claim_id, cl.points_awarded
           FROM activity_completions ac LEFT JOIN campaign_claims cl ON cl.activity_completion_id=ac.completion_id
          WHERE ac.reservation_id=$1`, [reservation.reservation_id]
      );
      await client.query("COMMIT");
      transactionOpen = false;
      return { status: "already_completed", rewarded: Boolean(existing.rows[0]?.campaign_claim_id),
        pointsAwarded: existing.rows[0]?.points_awarded ?? null };
    }
    const now = Date.now();
    if (reservation.status !== "confirmed" || reservation.event_status !== "scheduled" ||
        new Date(reservation.starts_at).getTime() > now || new Date(reservation.ends_at).getTime() + RESERVATION_PASS_GRACE_SECONDS * 1000 < now ||
        pass.expiresAt <= Math.floor(now / 1000)) {
      throw apiError(409, "Reservation is not eligible for check-in.");
    }

    const completed = await client.query(
      `UPDATE reservations SET status='completed', completed_at=now()
        WHERE reservation_id=$1 AND status='confirmed'
        RETURNING completed_at`, [reservation.reservation_id]
    );
    if (!completed.rows[0]) throw apiError(409, "Reservation is not eligible for check-in.");
    const completionResult = await client.query(
      `INSERT INTO activity_completions
         (guest_id, activity_id, reservation_id, source_system, source_reference,
          completed_at, verified_at, verification_source)
       VALUES ($1,$2,$3::uuid,'resortos-operator-checkin',$4::text,$5,now(),$6)
       RETURNING completion_id, completed_at`,
      [reservation.guest_id, reservation.activity_id, reservation.reservation_id,
        String(reservation.reservation_id), completed.rows[0].completed_at, operatorId]
    );
    const completion = completionResult.rows[0];

    // Lock the account and candidate campaigns before counting claims.
    const accountResult = await client.query(
      "SELECT account_id, tier FROM loyalty_accounts WHERE guest_id=$1 FOR UPDATE",
      [reservation.guest_id]
    );
    const account = accountResult.rows[0];
    let awarded = null;
    if (account && !GAMBLING_PATTERN.test(`${reservation.activity_name} ${reservation.activity_category}`)) {
      const campaigns = await client.query(
        `SELECT c.campaign_id, c.bonus_points, c.eligibility_rules,
                c.max_total_claims, c.max_claims_per_guest
           FROM campaigns c JOIN activities a ON a.activity_id=c.activity_id
          WHERE c.activity_id=$1 AND c.status='active' AND c.starts_at <= now() AND c.ends_at > now()
            AND lower(a.category || ' ' || a.name) !~ '(casino|gambl|wager|slot)'
          ORDER BY c.bonus_points DESC, c.created_at, c.campaign_id FOR UPDATE OF c`,
        [reservation.activity_id]
      );
      for (const campaign of campaigns.rows) {
        const rules = typeof campaign.eligibility_rules === "string" ? JSON.parse(campaign.eligibility_rules) : campaign.eligibility_rules;
        if (!validRules(rules) || !tierMeetsMinimum(account.tier, rules)) continue;
        const counts = await client.query(
          `SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE guest_id=$2)::int AS guest_total
             FROM campaign_claims WHERE campaign_id=$1`,
          [campaign.campaign_id, reservation.guest_id]
        );
        const count = counts.rows[0];
        if ((campaign.max_total_claims !== null && count.total >= campaign.max_total_claims) ||
            count.guest_total >= campaign.max_claims_per_guest) continue;

        const claimResult = await client.query(
          `INSERT INTO campaign_claims
             (campaign_id, activity_id, activity_completion_id, guest_id, points_awarded, verified_at, idempotency_key)
           VALUES ($1,$2,$3,$4,$5,now(),$6)
           RETURNING campaign_claim_id, points_awarded`,
          [campaign.campaign_id, reservation.activity_id, completion.completion_id, reservation.guest_id,
            campaign.bonus_points, `campaign-completion:${completion.completion_id}`]
        );
        const claim = claimResult.rows[0];
        await client.query(
          "UPDATE loyalty_accounts SET points_balance=points_balance+$1::bigint, updated_at=now() WHERE account_id=$2 AND guest_id=$3",
          [claim.points_awarded, account.account_id, reservation.guest_id]
        );
        await client.query(
          `INSERT INTO loyalty_transactions
             (account_id, guest_id, transaction_type, points_delta, idempotency_key, campaign_claim_id)
           VALUES ($1,$2,'earn',$3::bigint,$4,$5)`,
          [account.account_id, reservation.guest_id, claim.points_awarded,
            `campaign-claim:${claim.campaign_claim_id}:award`, claim.campaign_claim_id]
        );
        awarded = { campaignId: campaign.campaign_id, claimId: claim.campaign_claim_id,
          pointsAwarded: claim.points_awarded };
        break;
      }
    }

    await client.query("COMMIT");
    transactionOpen = false;
    return { status: "completed", completionId: completion.completion_id, reward: awarded };
  } catch (error) {
    if (transactionOpen) {
      try { await client.query("ROLLBACK"); } catch { discardClient = true; }
    }
    throw error;
  } finally {
    client.release(discardClient ? new Error("Campaign check-in rollback failed.") : undefined);
  }
}

module.exports = {
  createGuestCampaignRouter,
  createOperatorCampaignRouter,
  checkInReservation,
  tierMeetsMinimum,
  validRules,
};
