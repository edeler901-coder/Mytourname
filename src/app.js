const express = require("express");
const cors = require("cors");
const path = require("path");

const { db } = require("./config/firebase");
const { getPlayerDisplayName } = require("./services/playerNames");
const { router: registrationRouter } = require("./routes/registrationRoutes");
const { requireTelegramAuth } = require("./auth/telegramAuth");
const { createRoutes: createTournamentRoutes } = require("./routes/tournamentRoutes");
const { createRoutes: createStatsRoutes } = require("./routes/statsRoutes");
const { createRoutes: createMatchRoutes } = require("./routes/matchRoutes");
const { createRoutes: createWebhookRoutes } = require("./routes/webhookRoutes");

const {
  getMatchState,
  getBoardSelectionState,
  selectBoard,
  getPlayerCard,
  setPlayerMark,
  claimWinner
} = require("./services/matchService");


const {
  ENTRY_FEE,
  TOTAL_GROUPS,
  PRIZE_SPLIT
} = require("./services/tournamentConfig");

const app = express();

app.use(cors());
app.use(express.json());

// Frontend
app.use(express.static(path.join(__dirname, "../public")));

// Tournament registration
app.use("/api/tournament", registrationRouter);

// Health check
app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    server: "Bingo Champions",
    time: new Date().toISOString()
  });
});

// Tournament settings and live registration statistics

const routeDependencies = {
  db,
  getPlayerDisplayName,
  requireTelegramAuth,
  ENTRY_FEE,
  TOTAL_GROUPS,
  PRIZE_SPLIT,
  getCurrentTournamentDate,
  getPlayerMatch,
  getLatestCompletedPlayerMatch,
  getMatchState,
  getBoardSelectionState,
  selectBoard,
  getPlayerCard,
  setPlayerMark,
  claimWinner,
  parseIncomingPaymentSms
};

app.use(createTournamentRoutes(routeDependencies));
app.use(createStatsRoutes(routeDependencies));
app.use(createMatchRoutes(routeDependencies));
app.use(createWebhookRoutes(routeDependencies));

module.exports = app;
