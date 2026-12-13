const express = require("express");
const { createLoginRateLimiter } = require("../middleware/loginRateLimit");
const { getPostgresPool } = require("../database");
const { createGuestAccessToken } = require("../auth/guestTokens");
const { verifyGuestPassword } = require("../auth/passwords");

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_BYTES = 254;
const MAX_PASSWORD_BYTES = 1024;

function createGuestAuthRouter({
  findGuestByEmail = async (email) => {
    const result = await getPostgresPool().query(
      "SELECT guest_id, password_hash FROM guests WHERE lower(email) = $1 LIMIT 1",
      [email]
    );
    return result.rows[0] || null;
  },
  checkPassword = verifyGuestPassword,
  issueToken = createGuestAccessToken,
  limit = 5,
} = {}) {
  const router = express.Router();
  const loginLimiter = createLoginRateLimiter({ limit });

  router.post("/login", loginLimiter, async (request, response) => {
    const body = request.body;
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof body.email !== "string" ||
      typeof body.password !== "string"
    ) {
      return response.status(400).json({ error: "Invalid login request." });
    }

    const email = body.email.trim().toLowerCase();
    const password = body.password;
    if (
      Buffer.byteLength(email, "utf8") === 0 ||
      Buffer.byteLength(email, "utf8") > MAX_EMAIL_BYTES ||
      !EMAIL_PATTERN.test(email) ||
      Buffer.byteLength(password, "utf8") === 0 ||
      Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES
    ) {
      return response.status(400).json({ error: "Invalid login request." });
    }

    try {
      const guest = await findGuestByEmail(email);
      const passwordMatches = await checkPassword(
        guest?.password_hash ?? null,
        password
      );

      if (!guest?.password_hash || !passwordMatches) {
        return response.status(401).json({ error: "Invalid email or password." });
      }

      const token = await issueToken(guest.guest_id);
      return response.status(200).json(token);
    } catch {
      return response.status(500).json({ error: "Authentication is temporarily unavailable." });
    }
  });

  return router;
}

module.exports = { createGuestAuthRouter };
