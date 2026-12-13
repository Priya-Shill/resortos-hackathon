// One preference document per guest.
db.guest_preferences.createIndex(
  { guestId: 1 },
  { unique: true, name: "guest_preferences_guest_unique" }
);

// eventId must be stable when event-log writes are retried.
db.resort_event_logs.createIndex(
  { eventId: 1 },
  { unique: true, name: "resort_event_logs_event_unique" }
);

db.resort_event_logs.createIndex(
  { guestId: 1, occurredAt: -1 },
  { name: "resort_event_logs_guest_time" }
);

db.resort_event_logs.createIndex(
  { eventType: 1, occurredAt: -1 },
  { name: "resort_event_logs_type_time" }
);
