const { createHash, createHmac, timingSafeEqual } = require("node:crypto");
const { getJwtConfiguration } = require("../auth/guestTokens");

const RESERVATION_PASS_PURPOSE = "reservation-pass";
const RESERVATION_PASS_KEY_LABEL = "resortos:reservation-pass:signing-key:v1";
// A pass remains valid for 24 hours after the scheduled event end time.
const RESERVATION_PASS_GRACE_SECONDS = 24 * 60 * 60;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

function getPassSigningConfiguration(env = process.env) {
  const { secret, issuer, audience } = getJwtConfiguration(env);
  const key = createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(RESERVATION_PASS_KEY_LABEL)
    .digest();

  return {
    key,
    issuer: `${issuer}:reservation-pass`,
    audience: `${audience}:reservation-pass`,
  };
}

function getPassExpirationSeconds(eventEndsAt) {
  const endsAtMilliseconds = new Date(eventEndsAt).getTime();
  if (!Number.isFinite(endsAtMilliseconds)) {
    throw new Error("Reservation event end time is invalid.");
  }
  return Math.floor(
    (endsAtMilliseconds + RESERVATION_PASS_GRACE_SECONDS * 1000) / 1000
  );
}

async function createReservationPassToken(reservationId, eventEndsAt, env = process.env) {
  if (typeof reservationId !== "string" || !UUID_PATTERN.test(reservationId)) {
    throw new Error("Reservation identity is invalid.");
  }

  const { key, issuer, audience } = getPassSigningConfiguration(env);
  const expiration = getPassExpirationSeconds(eventEndsAt);
  const { SignJWT } = await import("jose");
  return new SignJWT({ purpose: RESERVATION_PASS_PURPOSE, reservationId })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime(expiration)
    .sign(key);
}

function hashReservationPass(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function passHashesMatch(storedHash, expectedHash) {
  if (
    typeof storedHash !== "string" ||
    !HASH_PATTERN.test(storedHash) ||
    !HASH_PATTERN.test(expectedHash)
  ) {
    return false;
  }
  return timingSafeEqual(Buffer.from(storedHash, "hex"), Buffer.from(expectedHash, "hex"));
}

function invalidPassError() {
  return new Error("Reservation pass is invalid or unavailable.");
}

function issueError(status, publicMessage) {
  return { status, publicMessage };
}

async function issueReservationPass(pool, guestId, reservationId, env = process.env) {
  const client = await pool.connect();
  let transactionOpen = false;
  let discardClient = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    const reservationResult = await client.query(
      `SELECT r.reservation_id, r.status, r.qr_pass_token_hash,
              e.status AS event_status, e.ends_at
         FROM reservations AS r
         JOIN events AS e
           ON e.event_id = r.event_id
          AND e.activity_id = r.activity_id
        WHERE r.reservation_id = $1 AND r.guest_id = $2
        FOR UPDATE OF r, e`,
      [reservationId, guestId]
    );
    const reservation = reservationResult.rows[0];
    if (!reservation) throw issueError(404, "Reservation not found.");
    if (reservation.status !== "confirmed" || reservation.event_status !== "scheduled") {
      throw issueError(409, "Reservation pass is unavailable.");
    }

    const expiration = getPassExpirationSeconds(reservation.ends_at);
    if (expiration <= Math.floor(Date.now() / 1000)) {
      throw issueError(409, "Reservation pass is expired.");
    }

    const passToken = await createReservationPassToken(
      reservation.reservation_id,
      reservation.ends_at,
      env
    );
    const passHash = hashReservationPass(passToken);

    if (reservation.qr_pass_token_hash === null) {
      const updateResult = await client.query(
        `UPDATE reservations
            SET qr_pass_token_hash = $3
          WHERE reservation_id = $1
            AND guest_id = $2
            AND status = 'confirmed'
            AND qr_pass_token_hash IS NULL
          RETURNING qr_pass_token_hash`,
        [reservation.reservation_id, guestId, passHash]
      );
      if (
        updateResult.rows.length !== 1 ||
        !passHashesMatch(updateResult.rows[0].qr_pass_token_hash, passHash)
      ) {
        throw issueError(409, "Reservation pass is unavailable.");
      }
    } else if (!passHashesMatch(reservation.qr_pass_token_hash, passHash)) {
      throw issueError(409, "Reservation pass is unavailable.");
    }

    await client.query("COMMIT");
    transactionOpen = false;
    return {
      passToken,
      expiresAt: new Date(expiration * 1000).toISOString(),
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
    client.release(discardClient ? new Error("Reservation pass rollback failed.") : undefined);
  }
}

async function verifyReservationPassToken(token, env = process.env) {
  if (typeof token !== "string" || token.length === 0) throw invalidPassError();

  let payload;
  let protectedHeader;
  let issuer;
  let audience;
  try {
    const config = getPassSigningConfiguration(env);
    issuer = config.issuer;
    audience = config.audience;
    const { jwtVerify } = await import("jose");
    const verified = await jwtVerify(token, config.key, {
      algorithms: ["HS256"],
      issuer,
      audience,
    });
    payload = verified.payload;
    protectedHeader = verified.protectedHeader;
  } catch {
    throw invalidPassError();
  }

  const claimNames = Object.keys(payload).sort();
  if (
    protectedHeader.alg !== "HS256" ||
    protectedHeader.typ !== "JWT" ||
    claimNames.join(",") !== "aud,exp,iss,purpose,reservationId" ||
    payload.iss !== issuer ||
    payload.aud !== audience ||
    payload.purpose !== RESERVATION_PASS_PURPOSE ||
    typeof payload.reservationId !== "string" ||
    !UUID_PATTERN.test(payload.reservationId) ||
    !Number.isInteger(payload.exp)
  ) {
    throw invalidPassError();
  }

  return { reservationId: payload.reservationId, expiresAt: payload.exp };
}

async function verifyReservationPass(pool, token, env = process.env) {
  const verifiedPass = await verifyReservationPassToken(token, env);
  let result;
  try {
    result = await pool.query(
      `SELECT r.reservation_id, r.status, r.qr_pass_token_hash,
              e.status AS event_status, e.ends_at
         FROM reservations AS r
         JOIN events AS e
           ON e.event_id = r.event_id
          AND e.activity_id = r.activity_id
        WHERE r.reservation_id = $1`,
      [verifiedPass.reservationId]
    );
  } catch {
    throw new Error("Reservation pass verification is temporarily unavailable.");
  }

  const reservation = result.rows[0];
  if (
    !reservation ||
    reservation.status !== "confirmed" ||
    reservation.event_status !== "scheduled" ||
    verifiedPass.expiresAt !== getPassExpirationSeconds(reservation.ends_at) ||
    !passHashesMatch(reservation.qr_pass_token_hash, hashReservationPass(token))
  ) {
    throw invalidPassError();
  }

  return { reservationId: reservation.reservation_id };
}

module.exports = {
  RESERVATION_PASS_GRACE_SECONDS,
  createReservationPassToken,
  hashReservationPass,
  issueReservationPass,
  verifyReservationPass,
  verifyReservationPassToken,
};
