const ACCESS_TOKEN_LIFETIME_SECONDS = 30 * 60;
const GUEST_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OPERATOR_UUID_PATTERN = GUEST_UUID_PATTERN;

function getJwtConfiguration(env = process.env) {
  const secret = env.JWT_SECRET;
  const issuer = env.JWT_ISSUER;
  const audience = env.JWT_AUDIENCE;

  if (
    typeof secret !== "string" ||
    Buffer.byteLength(secret, "utf8") < 32 ||
    /^(CHANGE_ME|REPLACE_ME|YOUR_)/i.test(secret) ||
    secret !== secret.trim() ||
    typeof issuer !== "string" ||
    issuer.trim() === "" ||
    typeof audience !== "string" ||
    audience.trim() === ""
  ) {
    throw new Error("JWT configuration is missing or invalid.");
  }

  return { secret, issuer, audience };
}

function validateJwtConfiguration(env = process.env) {
  getJwtConfiguration(env);
}

async function createGuestAccessToken(guestId, env = process.env) {
  if (typeof guestId !== "string" || !GUEST_UUID_PATTERN.test(guestId)) {
    throw new Error("A valid guest identity is required to issue a token.");
  }

  const { secret, issuer, audience } = getJwtConfiguration(env);
  const { SignJWT } = await import("jose");
  const now = Math.floor(Date.now() / 1000);
  const key = new TextEncoder().encode(secret);
  const accessToken = await new SignJWT({ role: "guest" })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(guestId)
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt(now)
    .setExpirationTime(now + ACCESS_TOKEN_LIFETIME_SECONDS)
    .sign(key);

  return {
    accessToken,
    tokenType: "Bearer",
    expiresIn: ACCESS_TOKEN_LIFETIME_SECONDS,
    expiresAt: new Date((now + ACCESS_TOKEN_LIFETIME_SECONDS) * 1000).toISOString(),
  };
}

async function verifyGuestAccessToken(token, env = process.env) {
  const { secret, issuer, audience } = getJwtConfiguration(env);
  const { jwtVerify } = await import("jose");
  const { payload, protectedHeader } = await jwtVerify(
    token,
    new TextEncoder().encode(secret),
    { algorithms: ["HS256"], issuer, audience }
  );

  if (
    protectedHeader.alg !== "HS256" ||
    payload.role !== "guest" ||
    typeof payload.sub !== "string" ||
    !GUEST_UUID_PATTERN.test(payload.sub) ||
    !Number.isInteger(payload.iat) ||
    !Number.isInteger(payload.exp)
  ) {
    throw new Error("Guest access token is invalid.");
  }

  return { guestId: payload.sub };
}

async function createOperatorAccessToken(operatorId, env = process.env) {
  if (typeof operatorId !== "string" || !OPERATOR_UUID_PATTERN.test(operatorId)) {
    throw new Error("A valid operator identity is required to issue a token.");
  }

  const { secret, issuer, audience } = getJwtConfiguration(env);
  const { SignJWT } = await import("jose");
  const now = Math.floor(Date.now() / 1000);
  const accessToken = await new SignJWT({ role: "operator" })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(operatorId)
    .setIssuer(issuer)
    .setAudience(`${audience}:operator`)
    .setIssuedAt(now)
    .setExpirationTime(now + ACCESS_TOKEN_LIFETIME_SECONDS)
    .sign(new TextEncoder().encode(secret));

  return {
    accessToken,
    tokenType: "Bearer",
    expiresIn: ACCESS_TOKEN_LIFETIME_SECONDS,
    expiresAt: new Date((now + ACCESS_TOKEN_LIFETIME_SECONDS) * 1000).toISOString(),
  };
}

async function verifyOperatorAccessToken(token, env = process.env) {
  const { secret, issuer, audience } = getJwtConfiguration(env);
  const { jwtVerify } = await import("jose");
  const { payload, protectedHeader } = await jwtVerify(
    token,
    new TextEncoder().encode(secret),
    { algorithms: ["HS256"], issuer, audience: `${audience}:operator` }
  );

  if (
    protectedHeader.alg !== "HS256" ||
    payload.role !== "operator" ||
    typeof payload.sub !== "string" ||
    !OPERATOR_UUID_PATTERN.test(payload.sub) ||
    !Number.isInteger(payload.iat) ||
    !Number.isInteger(payload.exp)
  ) {
    throw new Error("Operator access token is invalid.");
  }
  return { operatorId: payload.sub };
}

module.exports = {
  ACCESS_TOKEN_LIFETIME_SECONDS,
  createOperatorAccessToken,
  createGuestAccessToken,
  getJwtConfiguration,
  validateJwtConfiguration,
  verifyGuestAccessToken,
  verifyOperatorAccessToken,
};
