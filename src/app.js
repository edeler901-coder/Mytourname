const express = require("express");
const cors = require("cors");
const path = require("path");

const { db } = require("./config/firebase");
const { consumeAdminPreviewToken } = require("./services/adminPreviewTokens");
const { getPlayerDisplayName } = require("./services/playerNames");
const { router: registrationRouter } = require("./routes/registrationRoutes");
const { requireTelegramAuth } = require("./auth/telegramAuth");
const { createRoutes: createTournamentRoutes } = require("./routes/tournamentRoutes");
const { createRoutes: createStatsRoutes } = require("./routes/statsRoutes");
const { createRoutes: createMatchRoutes } = require("./routes/matchRoutes");
const { createRoutes: createWebhookRoutes } = require("./routes/webhookRoutes");
const { createPhoneReadOnlyRoutes } = require("./routes/phoneReadOnlyRoutes");
const { createCentralPhoneRoutes } = require("./routes/centralPhoneRoutes");
const { Pool } = require("pg");
const { createCentralPhoneChangeFeed } = require("./services/centralPhoneChangeFeed");
const centralPhonePgPool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, max: 5, idleTimeoutMillis: 30000 })
  : null;
if (centralPhonePgPool) {
  centralPhonePgPool.on("error", error => console.error("Central phone PostgreSQL pool error:", error));
}
const centralPhoneChangeFeed = createCentralPhoneChangeFeed({ db, pgPool: centralPhonePgPool });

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

function getCurrentTournamentDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Addis_Ababa",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const date = {};

  parts.forEach(part => {
    date[part.type] = part.value;
  });

  return `${date.year}-${date.month}-${date.day}`;
}

async function getPlayerMatch(telegramId) {
  const tournamentDate = getCurrentTournamentDate();
  const playerId = String(telegramId);

  // Read only this player's assignment instead of downloading the full
  // tournament (groups, brackets, registrations, and player records).
  const assignmentSnapshot = await db
    .ref(`tournaments/${tournamentDate}/playerAssignments/${playerId}`)
    .once("value");

  const assignment = assignmentSnapshot.val();

  if (!assignment || !assignment.matchId) {
    throw new Error("Your match assignment was not found.");
  }

  // The assignment is updated whenever the player advances to a new round.
  // Match state is stored separately under /matches/{matchId}.
  const matchSnapshot = await db
    .ref(`tournaments/${tournamentDate}/matches/${assignment.matchId}`)
    .once("value");

  const group = matchSnapshot.val();

  if (!group || !Array.isArray(group.players) ||
      !group.players.some(player =>
        String(player.telegramId) === playerId
      )) {
    throw new Error("Your assigned match could not be found.");
  }

  return { tournamentDate, group };
}

// Find the player's latest completed match when they have no active assignment.
async function getLatestCompletedPlayerMatch(playerId) {
  const accountSnapshot = await db.ref("players/" + playerId).once("value");
  const account = accountSnapshot.val() || {};
  const results = Object.values(account.matchResults || {})
    .filter(item => item && item.matchId && item.tournamentDate)
    .sort((a, b) => Number(b.completedAt || 0) - Number(a.completedAt || 0));

  for (const item of results) {
    const matchSnapshot = await db
      .ref("tournaments/" + item.tournamentDate + "/matches/" + item.matchId)
      .once("value");
    const match = matchSnapshot.val();
    if (!match || !Array.isArray(match.players) ||
        !match.players.some(player => String(player.telegramId) === playerId)) {
      continue;
    }

    const winnerId = match.winner ? String(match.winner.telegramId || "") : "";
    const winnerPlayer = winnerId
      ? match.players.find(player => String(player.telegramId) === winnerId)
      : null;
    const winnerName = winnerPlayer
      ? await getPlayerDisplayName(winnerPlayer)
      : (match.winner ? match.winner.displayName || "Winner" : null);

    const isWinner = winnerId === playerId;
    return {
      matchId: match.matchId || item.matchId,
      tournamentDate: item.tournamentDate,
      stage: match.roundKey || "preliminary",
      roundLabel: match.roundLabel ||
        (match.groupNumber ? "Preliminary Group " + match.groupNumber : "Tournament Match"),
      groupNumber: match.groupNumber || null,
      matchNumber: match.matchNumber || match.groupNumber || null,
      status: "completed",
      result: isWinner ? "won" : "lost",
      scheduledAt: match.scheduledAt ? new Date(match.scheduledAt).getTime() : null,
      boardNumber: null,
      winner: winnerId ? {
        displayName: winnerName || "Winner",
        boardNumber: match.winner.boardNumber || null,
        isYou: isWinner
      } : null,
      drawnNumbers: Array.isArray(match.drawnNumbers) ? match.drawnNumbers : [],
      countdown: { phase: null, targetAt: null, remainingMs: null }
    };
  }

  return null;
}


function parseIncomingPaymentSms(message) {
  const text = String(message || "").trim();
  if (!text || text.length > 5000) return null;

  const idMatches = [...text.matchAll(/\b(?:[A-Z0-9]{8,24})\b/gi)].filter(match => {
    const token = match[0];
    return /[A-Z]/i.test(token) && /\d/.test(token) || /^\d{10,24}$/.test(token);
  });
  if (!idMatches.length) return null;
  const transactionId = idMatches[idMatches.length - 1][0].toUpperCase();

  // Prefer the final monetary-looking number before the transaction date.
  // This avoids interpreting the later account-balance figure as the payment amount.
  const dateMatch = text.match(/(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  const beforeDate = dateMatch ? text.slice(0, dateMatch.index) : text;
  const numberMatches = [...beforeDate.matchAll(/(?:^|[^\d*])([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)(?![\d*])/g)];
  if (!numberMatches.length) return null;
  const amount = Number(numberMatches[numberMatches.length - 1][1].replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) return null;

  let transactionTime = null;
  if (dateMatch) {
    const day = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const year = Number(dateMatch[3]);
    const hour = Number(dateMatch[4]);
    const minute = Number(dateMatch[5]);
    const second = Number(dateMatch[6] || 0);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12 &&
        hour <= 23 && minute <= 59 && second <= 59) {
      // SMS timestamps are local Ethiopia time (UTC+3).
      transactionTime = Date.UTC(year, month - 1, day, hour - 3, minute, second);
    }
  }
  return { transactionId, amount, transactionTime };
}


const app = express();

app.use(cors());
app.use(express.json());

// Frontend
app.use(express.static(path.join(__dirname, "../public")));

// Tournament registration
app.use("/api/tournament", registrationRouter);

// One-time, short-lived admin-only Game Room preview access.
app.get("/api/admin/game-room-preview/:token", (req, res) => {
  if (!consumeAdminPreviewToken(req.params.token)) {
    return res.status(401).json({ success: false, error: "This preview link is invalid or expired. Generate a new one from Admin Bot." });
  }
  res.set("Cache-Control", "no-store");
  return res.json({ success: true });
});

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
// Separate, revocable GET-only credentials for the Android player-data cache.
app.use(createPhoneReadOnlyRoutes({ db, requireTelegramAuth }));
// Admin-only central phone database export; independent of player account linking.
app.use(createCentralPhoneRoutes({ db, feed: centralPhoneChangeFeed }));

module.exports = app;
