const express = require("express");
const { getPostgresPool } = require("../database");

function createRewardsRouter({ getPool = getPostgresPool } = {}) {
  const router = express.Router();

  router.get("/", async (_request, response) => {
    try {
      const result = await getPool().query(
        `SELECT reward_id, name, points_cost
           FROM rewards
          WHERE active = true
          ORDER BY name ASC, reward_id ASC`
      );
      return response.status(200).json({
        rewards: result.rows.map((reward) => ({
          rewardId: reward.reward_id,
          name: reward.name,
          pointsCost: reward.points_cost,
        })),
      });
    } catch {
      return response.status(500).json({ error: "Rewards are temporarily unavailable." });
    }
  });

  return router;
}

module.exports = { createRewardsRouter };
