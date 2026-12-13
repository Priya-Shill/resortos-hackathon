const { rateLimit } = require("express-rate-limit");

const DEVELOPMENT_BYPASS_FLAG = "RESORTOS_DISABLE_LOGIN_RATE_LIMIT";

function createLoginRateLimiter({ limit = 5, windowMs = 15 * 60 * 1000 } = {}) {
  const developmentBypass = process.env.NODE_ENV === "development" &&
    process.env[DEVELOPMENT_BYPASS_FLAG] === "true";
  if (developmentBypass) return (_request, _response, next) => next();

  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_request, response) =>
      response.status(429).json({ error: "Too many login attempts. Try again later." }),
  });
}

module.exports = { createLoginRateLimiter, DEVELOPMENT_BYPASS_FLAG };
