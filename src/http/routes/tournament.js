const express = require("express");
const { getDatabase } = require("../../config/firebase");
const { getAddisDateKey } = require("../../utils/addisTime");
const { getNextTournamentDate } = require("../../domain/tournament/tournamentService");
const { requireTelegramAuth } = require("../middleware/telegramAuth");

const router = express.Router();

function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

async function loadTournament(date) {
  const snapshot = await getDatabase().ref("tournaments/" + date).get();
  return snapshot.exists() ? snapshot.val() : null;
}

router.get("/brackets", async (req, res) => {
  try {
    const requestedDate = req.query.date;
    if (requestedDate && !validDate(requestedDate)) {
      return res.status(400).json({ success: false, error: "Invalid tournament date." });
    }

    const date = requestedDate || getAddisDateKey();
    let tournament = await loadTournament(date);

    if (!tournament && !requestedDate) {
      const nextDate = getNextTournamentDate();
      tournament = await loadTournament(nextDate);
    }

    if (!tournament) {
      return res.json({
        success: true,
        tournamentDate: date,
        status: "not_created",
        groups: []
      });
    }

    const groups = Object.values(tournament.groups || {})
      .sort((a, b) => Number(a.groupNumber) - Number(b.groupNumber))
      .map(group => ({
        groupId: group.groupId,
        groupNumber: group.groupNumber,
        status: group.status,
        scheduledAt: group.scheduledAt || null,
        playerCount: Number(group.playerCount || 0),
        players: Object.values(group.players || {})
          .map(player => ({
            playerId: player.playerId,
            displayName: player.displayName,
            username: player.username || null
          }))
      }));

    return res.json({
      success: true,
      tournamentDate: tournament.tournamentDate,
      status: tournament.status,
      groupsCreatedAt: tournament.assignmentsCreatedAt || null,
      groups
    });
  } catch (error) {
    console.error("Tournament brackets lookup failed:", error);
    return res.status(500).json({ success: false, error: "Unable to load tournament brackets." });
  }
});

router.get("/my-assignment", requireTelegramAuth, async (req, res) => {
  try {
    const requestedDate = req.query.date;
    if (requestedDate && !validDate(requestedDate)) {
      return res.status(400).json({ success: false, error: "Invalid tournament date." });
    }

    const date = requestedDate || getAddisDateKey();
    let tournament = await loadTournament(date);

    if (!tournament && !requestedDate) {
      const nextDate = getNextTournamentDate();
      tournament = await loadTournament(nextDate);
    }

    const playerId = String(req.telegramUser.id);
    const assignment = tournament && tournament.assignments &&
      tournament.assignments[playerId];

    return res.json({
      success: true,
      tournamentDate: tournament ? tournament.tournamentDate : date,
      assigned: Boolean(assignment),
      assignment: assignment || null
    });
  } catch (error) {
    console.error("Player assignment lookup failed:", error);
    return res.status(500).json({ success: false, error: "Unable to load your assignment." });
  }
});

module.exports = router;
