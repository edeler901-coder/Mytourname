const express = require("express");
const { getDatabase } = require("../../config/firebase");
const { getKnockoutBracket } = require("../../domain/tournament/knockoutService");
const { matchPath } = require("../../domain/tournament/paths");

const router = express.Router();

function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

router.get("/:date/bracket", async (req, res) => {
  const date = req.params.date;
  if (!validDate(date)) {
    return res.status(400).json({ success: false, error: "Invalid tournament date." });
  }

  try {
    const bracket = await getKnockoutBracket(date);
    if (!bracket) {
      return res.json({ success: true, status: "waiting_for_preliminary", rounds: {} });
    }

    const rounds = {};
    for (const [roundKey, round] of Object.entries(bracket.rounds || {})) {
      const matches = [];
      for (const matchId of round.matches || []) {
        const snapshot = await getDatabase().ref(matchPath(date, matchId)).get();
        const match = snapshot.val();
        if (!match) continue;

        matches.push({
          matchId,
          matchNumber: match.matchNumber,
          status: match.status,
          scheduledAt: match.scheduledAt || null,
          players: Object.values(match.players || {}).map(player => ({
            playerId: player.playerId,
            displayName: player.displayName || "Player"
          })),
          winner: match.winner || null
        });
      }
      rounds[roundKey] = {
        label: round.label,
        status: round.status,
        matches
      };
    }

    return res.json({
      success: true,
      status: bracket.status,
      currentRound: bracket.currentRound || null,
      champion: bracket.champion || null,
      rounds
    });
  } catch (error) {
    console.error("Knockout bracket lookup failed:", error);
    return res.status(500).json({ success: false, error: "Unable to load knockout bracket." });
  }
});

module.exports = router;
