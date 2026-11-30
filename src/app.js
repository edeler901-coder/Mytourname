const express = require("express");
const cors = require("cors");
const { initializeFirebase } = require("./config/firebase");
const apiRoutes = require("./http/routes");

function createApp() {
  initializeFirebase();

  const app = express();
  app.disable("x-powered-by");
  app.use(cors());
  app.use(express.json({ limit: "100kb" }));

  app.get("/health", (_req, res) => {
    res.json({ success: true, service: "bingo-champions", status: "ready" });
  });

  app.use("/api", apiRoutes);

  app.use((req, res) => {
    res.status(404).json({
      success: false,
      error: "API endpoint not found."
    });
  });

  app.use((error, _req, res, _next) => {
    console.error("Unhandled API error:", error);
    res.status(500).json({
      success: false,
      error: "An unexpected server error occurred."
    });
  });

  return app;
}

module.exports = { createApp };
