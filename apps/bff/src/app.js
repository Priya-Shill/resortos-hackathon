const express = require("express");
const { createGuestAuthRouter } = require("./routes/guestAuth");
const { createOperatorAuthRouter } = require("./routes/operatorAuth");
const { createGuestCampaignRouter, createOperatorCampaignRouter } = require("./routes/campaigns");
const { createLoyaltyRouter } = require("./routes/loyalty");
const { createRewardsRouter } = require("./routes/rewards");
const { createExperiencesRouter } = require("./routes/experiences");
const { createReservationsRouter } = require("./routes/reservations");
const { createPlayLimitsRouter } = require("./routes/playLimits");
const { createConciergeRouter } = require("./routes/concierge");
const { requireGuestAuth } = require("./middleware/requireGuestAuth");
const { requireOperatorAuth } = require("./middleware/requireOperatorAuth");

const app = express();
app.use(express.json({ limit: "16kb" }));

app.get("/api/health", (_request, response) => {
  response.status(200).json({
    service: "ResortOS BFF",
    status: "ok",
  });
});

app.use("/api/auth/guest", createGuestAuthRouter());
app.use("/api/auth/operator", createOperatorAuthRouter());
app.use("/api/loyalty", requireGuestAuth(), createLoyaltyRouter());
app.use("/api/rewards", requireGuestAuth(), createRewardsRouter());
app.use("/api/experiences", requireGuestAuth(), createExperiencesRouter());
app.use("/api/reservations", requireGuestAuth(), createReservationsRouter());
app.use("/api/campaigns", requireGuestAuth(), createGuestCampaignRouter());
app.use("/api/concierge", requireGuestAuth(), createConciergeRouter());
app.use("/api/operator", requireOperatorAuth(), createOperatorCampaignRouter());
const playLimitsRouter = createPlayLimitsRouter();
app.use("/api/play-limits", requireGuestAuth(), playLimitsRouter);
app.use("/api/play-sessions", requireGuestAuth(), playLimitsRouter.playSessionsRouter);

module.exports = app;
