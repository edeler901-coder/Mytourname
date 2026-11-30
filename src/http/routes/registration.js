const express = require("express");
const { getDatabase } = require("../../config/firebase");
const { TOURNAMENT } = require("../../config/tournament");
const { requireTelegramAuth } = require("../middleware/telegramAuth");
const { registerPlayerForTournament } = require("../../domain/tournament/registrationService");

const router = express.Router();

function addOneDay(dateKey) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

function getTomorrowTournamentDate() {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Addis_Ababa",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
  return addOneDay(today);
}

router.get("/status", requireTelegramAuth, async (req, res) => {
  try {
    const tournamentDate = getTomorrowTournamentDate();
    const snapshot = await getDatabase()
      .ref("players/" + String(req.telegramUser.id) +
        "/tournamentRegistrations/" + tournamentDate)
      .get();
    const registration = snapshot.val();

    return res.json({
      success: true,
      registered: Boolean(registration && registration.status === "registered"),
      tournamentDate
    });
  } catch (error) {
    console.error("Registration status lookup failed:", error);
    return res.status(500).json({
      success: false,
      error: "Unable to check registration status."
    });
  }
});

router.post("/register", requireTelegramAuth, async (req, res) => {
  try {
    const tournamentDate = getTomorrowTournamentDate();
    const snapshot = await getDatabase()
      .ref("tournaments/" + tournamentDate)
      .get();

    if (!snapshot.exists()) {
      return res.status(503).json({
        success: false,
        error: "The next tournament is not ready yet."
      });
    }

    const result = await registerPlayerForTournament(
      String(req.telegramUser.id),
      snapshot.val(),
      { accountType: "player" }
    );

    return res.json({
      success: true,
      message: result.alreadyRegistered
        ? "You are already registered."
        : "Tournament registration successful.",
      tournamentDate,
      entryFee: result.registration.entryFee,
      balance: result.balance,
      alreadyRegistered: result.alreadyRegistered
    });
  } catch (error) {
    console.error("Tournament registration failed:", error);
    const message = error.message || "Registration failed.";
    const status = /closed|deadline|next tournament|date does not match/i.test(message)
      ? 403
      : /insufficient/i.test(message)
        ? 400
        : /not found/i.test(message)
          ? 404
          : 500;

    return res.status(status).json({ success: false, error: message });
  }
});

module.exports = router;
