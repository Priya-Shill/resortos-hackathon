const express = require("express");
const { getPostgresPool } = require("../database");

const DEFAULT_TRANSACTION_LIMIT = 50;
const MAX_TRANSACTION_LIMIT = 100;
const MAX_TRANSACTION_OFFSET = 100_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function parseBoundedInteger(value, defaultValue, minimum, maximum) {
  if (value === undefined) return defaultValue;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : null;
}

function apiError(status, message) {
  return { status, publicMessage: message };
}

function createLoyaltyRouter({ getPool = getPostgresPool } = {}) {
  const router = express.Router();

  router.get("/account", async (request, response) => {
    try {
      const result = await getPool().query(
        `SELECT tier, points_balance
           FROM loyalty_accounts
          WHERE guest_id = $1`,
        [request.auth.guestId]
      );
      const account = result.rows[0];
      if (!account) {
        return response.status(404).json({ error: "Loyalty account not found." });
      }

      return response.status(200).json({
        tier: account.tier,
        pointsBalance: account.points_balance,
      });
    } catch {
      return response.status(500).json({ error: "Loyalty account is temporarily unavailable." });
    }
  });

  router.get("/transactions", async (request, response) => {
    const limit = parseBoundedInteger(
      request.query.limit,
      DEFAULT_TRANSACTION_LIMIT,
      1,
      MAX_TRANSACTION_LIMIT
    );
    const offset = parseBoundedInteger(
      request.query.offset,
      0,
      0,
      MAX_TRANSACTION_OFFSET
    );
    if (limit === null || offset === null) {
      return response.status(400).json({ error: "Invalid transaction pagination." });
    }

    try {
      const result = await getPool().query(
        `SELECT transaction.transaction_id, transaction.transaction_type,
                transaction.points_delta, transaction.redemption_id,
                transaction.campaign_claim_id, transaction.created_at
           FROM loyalty_accounts AS account
           JOIN loyalty_transactions AS transaction
             ON transaction.account_id = account.account_id
            AND transaction.guest_id = account.guest_id
          WHERE account.guest_id = $1
          ORDER BY transaction.created_at DESC, transaction.transaction_id DESC
          LIMIT $2 OFFSET $3`,
        [request.auth.guestId, limit, offset]
      );

      return response.status(200).json({
        transactions: result.rows.map((transaction) => ({
          transactionId: transaction.transaction_id,
          transactionType: transaction.transaction_type,
          pointsDelta: transaction.points_delta,
          redemptionId: transaction.redemption_id,
          campaignClaimId: transaction.campaign_claim_id,
          createdAt: transaction.created_at,
        })),
        limit,
        offset,
      });
    } catch {
      return response.status(500).json({ error: "Loyalty transactions are temporarily unavailable." });
    }
  });

  router.post("/redemptions", async (request, response) => {
    const body = request.body;
    const idempotencyKey = request.get("Idempotency-Key");
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).length !== 1 ||
      typeof body.rewardId !== "string" ||
      !UUID_PATTERN.test(body.rewardId) ||
      typeof idempotencyKey !== "string" ||
      !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)
    ) {
      return response.status(400).json({ error: "Invalid redemption request." });
    }

    try {
      const redemption = await redeemReward(
        getPool(),
        request.auth.guestId,
        body.rewardId,
        idempotencyKey
      );
      return response.status(201).json(redemption);
    } catch (error) {
      if (error?.status && error?.publicMessage) {
        return response.status(error.status).json({ error: error.publicMessage });
      }
      if (
        error?.code === "23505" &&
        error?.constraint === "redemptions_idempotency_key_key"
      ) {
        return response.status(409).json({
          error: "A redemption already exists for this idempotency key.",
        });
      }
      return response.status(500).json({ error: "Redemption is temporarily unavailable." });
    }
  });

  return router;
}

async function redeemReward(pool, guestId, rewardId, idempotencyKey) {
  const client = await pool.connect();
  let transactionOpen = false;
  let discardClient = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    const duplicateResult = await client.query(
      `SELECT redemption_id
         FROM redemptions
        WHERE idempotency_key = $1`,
      [idempotencyKey]
    );
    if (duplicateResult.rows[0]) {
      throw apiError(409, "A redemption already exists for this idempotency key.");
    }

    const rewardResult = await client.query(
      `SELECT reward_id, points_cost
         FROM rewards
        WHERE reward_id = $1 AND active = true
        FOR SHARE`,
      [rewardId]
    );
    const reward = rewardResult.rows[0];
    if (!reward) throw apiError(404, "Reward is unavailable.");

    const accountResult = await client.query(
      `SELECT account_id, points_balance
         FROM loyalty_accounts
        WHERE guest_id = $1
        FOR UPDATE`,
      [guestId]
    );
    const account = accountResult.rows[0];
    if (!account) throw apiError(404, "Loyalty account not found.");
    if (BigInt(account.points_balance) < BigInt(reward.points_cost)) {
      throw apiError(409, "Insufficient points.");
    }

    const balanceResult = await client.query(
      `UPDATE loyalty_accounts
          SET points_balance = points_balance - $1::bigint,
              updated_at = now()
        WHERE account_id = $2 AND guest_id = $3
          AND points_balance >= $1::bigint
        RETURNING points_balance`,
      [reward.points_cost, account.account_id, guestId]
    );
    if (!balanceResult.rows[0]) throw apiError(409, "Insufficient points.");

    const redemptionResult = await client.query(
      `INSERT INTO redemptions
         (account_id, guest_id, reward_id, points_cost, idempotency_key)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING redemption_id, created_at`,
      [account.account_id, guestId, reward.reward_id, reward.points_cost, idempotencyKey]
    );
    const redemption = redemptionResult.rows[0];

    await client.query(
      `INSERT INTO loyalty_transactions
         (account_id, guest_id, transaction_type, points_delta,
          idempotency_key, redemption_id)
       VALUES ($1, $2, 'redeem', -($3::bigint), $4, $5)`,
      [
        account.account_id,
        guestId,
        reward.points_cost,
        `redemption:${redemption.redemption_id}:debit`,
        redemption.redemption_id,
      ]
    );

    await client.query("COMMIT");
    transactionOpen = false;

    return {
      redemptionId: redemption.redemption_id,
      rewardId: reward.reward_id,
      pointsCost: reward.points_cost,
      pointsBalance: balanceResult.rows[0].points_balance,
      createdAt: redemption.created_at,
    };
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch {
        discardClient = true;
      }
    }
    throw error;
  } finally {
    client.release(discardClient ? new Error("Transaction rollback failed.") : undefined);
  }
}

module.exports = { createLoyaltyRouter };
