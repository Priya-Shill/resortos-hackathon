const express = require("express");

const app = express();

app.get("/api/health", (_request, response) => {
  response.status(200).json({
    service: "ResortOS BFF",
    status: "ok",
  });
});

module.exports = app;
