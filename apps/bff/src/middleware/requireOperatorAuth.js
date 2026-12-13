const { verifyOperatorAccessToken } = require("../auth/guestTokens");

function requireOperatorAuth() {
  return async function authenticateOperator(request, response, next) {
    const authorization = request.get("authorization");
    const match = typeof authorization === "string"
      ? /^Bearer ([^\s]+)$/i.exec(authorization)
      : null;

    if (!match) return response.status(401).json({ error: "Unauthorized" });
    try {
      const identity = await verifyOperatorAccessToken(match[1]);
      request.auth = { operatorId: identity.operatorId };
      return next();
    } catch {
      return response.status(401).json({ error: "Unauthorized" });
    }
  };
}

module.exports = { requireOperatorAuth };
