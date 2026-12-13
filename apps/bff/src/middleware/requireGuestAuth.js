const { verifyGuestAccessToken } = require("../auth/guestTokens");

function requireGuestAuth() {
  return async function authenticateGuest(request, response, next) {
    const authorization = request.get("authorization");
    const match =
      typeof authorization === "string"
        ? /^Bearer ([^\s]+)$/i.exec(authorization)
        : null;

    if (!match) {
      return response.status(401).json({ error: "Unauthorized" });
    }

    try {
      const identity = await verifyGuestAccessToken(match[1]);
      request.auth = { guestId: identity.guestId };
      return next();
    } catch {
      return response.status(401).json({ error: "Unauthorized" });
    }
  };
}

module.exports = { requireGuestAuth };
