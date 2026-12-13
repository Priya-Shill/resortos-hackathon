const express = require("express");
const { createLoginRateLimiter } = require("../middleware/loginRateLimit");
const { getPostgresPool } = require("../database");
const { verifyGuestPassword } = require("../auth/passwords");
const { createOperatorAccessToken } = require("../auth/guestTokens");

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function createOperatorAuthRouter({
  getPool = getPostgresPool,
  checkPassword = verifyGuestPassword,
  issueToken = createOperatorAccessToken,
  limit = 5,
} = {}) {
  const router = express.Router();
  const loginLimiter = createLoginRateLimiter({ limit });

  router.post("/login", loginLimiter, async (request, response) => {
    const body = request.body;
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        typeof body.email !== "string" || typeof body.password !== "string") {
      return response.status(400).json({ error: "Invalid login request." });
    }
    const email = body.email.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(email) || Buffer.byteLength(email) > 254 ||
        Buffer.byteLength(body.password) === 0 || Buffer.byteLength(body.password) > 1024) {
      return response.status(400).json({ error: "Invalid login request." });
    }

    try {
      const result = await getPool().query(
        "SELECT operator_id, password_hash FROM operators WHERE lower(email) = $1 LIMIT 1",
        [email]
      );
      const operator = result.rows[0];
      const passwordMatches = await checkPassword(operator?.password_hash ?? null, body.password);
      if (!operator?.password_hash || !passwordMatches) {
        return response.status(401).json({ error: "Invalid email or password." });
      }
      return response.status(200).json(await issueToken(operator.operator_id));
    } catch {
      return response.status(500).json({ error: "Authentication is temporarily unavailable." });
    }
  });
  return router;
}

module.exports = { createOperatorAuthRouter };
