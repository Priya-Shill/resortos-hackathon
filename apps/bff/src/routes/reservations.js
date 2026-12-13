const express = require("express");
const { getPostgresPool } = require("../database");
const { issueReservationPass } = require("../reservations/reservationPasses");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_PARTY_SIZE = 2_147_483_647;
const DEFAULT_RESERVATION_LIMIT = 20;
const MAX_RESERVATION_LIMIT = 50;
const MAX_RESERVATION_OFFSET = 100_000;

function parseBoundedInteger(value, defaultValue, minimum, maximum) {
  if (value === undefined) return defaultValue;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : null;
}

function apiError(status, publicMessage) {
  return { status, publicMessage };
}

function createReservationsRouter({ getPool = getPostgresPool } = {}) {
  const router = express.Router();

  router.get("/:reservationId/pass", async (request, response) => {
    const { reservationId } = request.params;
    if (!UUID_PATTERN.test(reservationId)) {
      return response.status(400).json({ error: "Invalid reservation ID." });
    }

    try {
      const pass = await issueReservationPass(
        getPool(),
        request.auth.guestId,
        reservationId
      );
      return response.status(200).json(pass);
    } catch (error) {
      if (error?.status && error?.publicMessage) {
        return response.status(error.status).json({ error: error.publicMessage });
      }
      return response.status(500).json({ error: "Reservation pass is temporarily unavailable." });
    }
  });

  router.get("/", async (request, response) => {
    const limit = parseBoundedInteger(
      request.query.limit,
      DEFAULT_RESERVATION_LIMIT,
      1,
      MAX_RESERVATION_LIMIT
    );
    const offset = parseBoundedInteger(
      request.query.offset,
      0,
      0,
      MAX_RESERVATION_OFFSET
    );
    if (limit === null || offset === null) {
      return response.status(400).json({ error: "Invalid reservation pagination." });
    }

    try {
      const result = await getPool().query(
        `SELECT r.reservation_id, r.event_id,
                r.activity_id, a.name AS experience_name,
                a.category AS experience_category, e.starts_at,
                e.ends_at, r.party_size, r.status, r.created_at
           FROM reservations AS r
           JOIN events AS e
             ON e.event_id = r.event_id
            AND e.activity_id = r.activity_id
           JOIN activities AS a ON a.activity_id = r.activity_id
          WHERE r.guest_id = $1
          ORDER BY e.starts_at DESC, r.created_at DESC, r.reservation_id DESC
          LIMIT $2 OFFSET $3`,
        [request.auth.guestId, limit, offset]
      );

      return response.status(200).json({
        reservations: result.rows.map((reservation) => ({
          reservationId: reservation.reservation_id,
          eventId: reservation.event_id,
          activityId: reservation.activity_id,
          experienceName: reservation.experience_name,
          experienceCategory: reservation.experience_category,
          startsAt: reservation.starts_at,
          endsAt: reservation.ends_at,
          partySize: reservation.party_size,
          status: reservation.status,
          createdAt: reservation.created_at,
        })),
        limit,
        offset,
      });
    } catch {
      return response.status(500).json({
        error: "Reservation history is temporarily unavailable.",
      });
    }
  });

  router.post("/", async (request, response) => {
    const body = request.body;
    const idempotencyKey = request.get("Idempotency-Key");
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).length !== 2 ||
      !Object.hasOwn(body, "eventId") ||
      !Object.hasOwn(body, "partySize") ||
      typeof body.eventId !== "string" ||
      !UUID_PATTERN.test(body.eventId) ||
      !Number.isSafeInteger(body.partySize) ||
      body.partySize < 1 ||
      body.partySize > MAX_PARTY_SIZE ||
      typeof idempotencyKey !== "string" ||
      !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)
    ) {
      return response.status(400).json({ error: "Invalid reservation request." });
    }

    try {
      const reservation = await createReservation(
        getPool(),
        request.auth.guestId,
        body.eventId,
        body.partySize,
        idempotencyKey
      );
      return response.status(201).json(reservation);
    } catch (error) {
      if (error?.status && error?.publicMessage) {
        return response.status(error.status).json({ error: error.publicMessage });
      }
      if (
        error?.code === "23505" &&
        [
          "reservations_idempotency_key_key",
          "reservations_guest_id_event_id_key",
        ].includes(error.constraint)
      ) {
        return response.status(409).json({
          error: "A reservation already exists for this request.",
        });
      }
      return response.status(500).json({ error: "Reservation is temporarily unavailable." });
    }
  });

  return router;
}

async function createReservation(pool, guestId, eventId, partySize, idempotencyKey) {
  const client = await pool.connect();
  let transactionOpen = false;
  let discardClient = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    const eventResult = await client.query(
      `SELECT e.event_id, e.activity_id, e.capacity
         FROM events AS e
         JOIN activities AS a ON a.activity_id = e.activity_id
        WHERE e.event_id = $1
          AND a.active = true
          AND e.status = 'scheduled'
          AND e.starts_at > now()
        FOR UPDATE OF e`,
      [eventId]
    );
    const event = eventResult.rows[0];
    if (!event) throw apiError(404, "Experience is unavailable.");

    const occupancyResult = await client.query(
      `SELECT COALESCE(SUM(party_size), 0)::bigint AS booked_party_size
         FROM reservations
        WHERE event_id = $1 AND status = 'confirmed'`,
      [eventId]
    );
    const bookedPartySize = BigInt(occupancyResult.rows[0].booked_party_size);
    const remainingCapacity = BigInt(event.capacity) - bookedPartySize;
    if (BigInt(partySize) > remainingCapacity) {
      throw apiError(409, "Not enough availability for this party size.");
    }

    const reservationResult = await client.query(
      `INSERT INTO reservations
         (guest_id, event_id, activity_id, party_size, status, idempotency_key)
       VALUES ($1, $2, $3, $4, 'confirmed', $5)
       RETURNING reservation_id, event_id, activity_id, party_size, status, created_at`,
      [guestId, event.event_id, event.activity_id, partySize, idempotencyKey]
    );
    const reservation = reservationResult.rows[0];

    await client.query("COMMIT");
    transactionOpen = false;

    return {
      reservationId: reservation.reservation_id,
      eventId: reservation.event_id,
      activityId: reservation.activity_id,
      partySize: reservation.party_size,
      status: reservation.status,
      createdAt: reservation.created_at,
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
    client.release(discardClient ? new Error("Reservation transaction rollback failed.") : undefined);
  }
}

module.exports = { createReservationsRouter };
