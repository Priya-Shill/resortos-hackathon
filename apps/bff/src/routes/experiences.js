const express = require("express");
const { getPostgresPool } = require("../database");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const AVAILABLE_EXPERIENCES_QUERY = `
  SELECT e.event_id, a.activity_id, a.name, a.category,
         NULL::text AS description, e.starts_at, e.ends_at, e.capacity,
         GREATEST(
           e.capacity::bigint - COALESCE(SUM(r.party_size), 0),
           0
         )::integer AS remaining_availability
    FROM events AS e
    JOIN activities AS a ON a.activity_id = e.activity_id
    LEFT JOIN reservations AS r
      ON r.event_id = e.event_id
     AND r.status = 'confirmed'
   WHERE a.active = true
     AND e.status = 'scheduled'
     AND e.starts_at > now()
     AND ($1::text IS NULL OR a.category = $1)
     AND ($2::uuid IS NULL OR e.event_id = $2)
   GROUP BY e.event_id, a.activity_id
  HAVING GREATEST(
           e.capacity::bigint - COALESCE(SUM(r.party_size), 0),
           0
         ) > 0
   ORDER BY e.starts_at ASC, e.event_id ASC`;

function createExperiencesRouter({ getPool = getPostgresPool } = {}) {
  const router = express.Router();

  router.get("/", async (request, response) => {
    const category = request.query.category;
    if (
      category !== undefined &&
      (typeof category !== "string" || category.trim().length === 0)
    ) {
      return response.status(400).json({ error: "Invalid experience category." });
    }

    try {
      const result = await getPool().query(
        AVAILABLE_EXPERIENCES_QUERY,
        [category === undefined ? null : category.trim(), null]
      );
      return response.status(200).json({
        experiences: result.rows.map(toExperienceResponse),
      });
    } catch {
      return response.status(500).json({ error: "Experiences are temporarily unavailable." });
    }
  });

  router.get("/:eventId", async (request, response) => {
    const { eventId } = request.params;
    if (!UUID_PATTERN.test(eventId)) {
      return response.status(400).json({ error: "Invalid event ID." });
    }

    try {
      const result = await getPool().query(
        AVAILABLE_EXPERIENCES_QUERY,
        [null, eventId]
      );
      const experience = result.rows[0];
      if (!experience) {
        return response.status(404).json({ error: "Experience not found." });
      }
      return response.status(200).json({ experience: toExperienceResponse(experience) });
    } catch {
      return response.status(500).json({ error: "Experiences are temporarily unavailable." });
    }
  });

  return router;
}

function toExperienceResponse(row) {
  return {
    eventId: row.event_id,
    activityId: row.activity_id,
    name: row.name,
    category: row.category,
    description: row.description,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    capacity: row.capacity,
    remainingAvailability: row.remaining_availability,
  };
}

module.exports = { createExperiencesRouter };
