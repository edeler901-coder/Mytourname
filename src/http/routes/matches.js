const express = require("express");
const { getDatabase } = require("../../config/firebase");
const { getBoard } = require("../../domain/bingo/boardCatalog");
const { selectBoard } = require("../../domain/matches/boardSelectionService");
const { getMatch } = require("../../domain/matches/matchService");
const { matchPath } = require("../../domain/tournament/paths");
const { requireTelegramAuth } = require("../middleware/telegramAuth");

const router = express.Router();

function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function validMatchId(value) {
  return typeof value === "string" &&
    /^(?:preliminary_group_\d{2}|knockout_(?:round_of_32|round_of_16|quarter_finals|semi_finals|grand_final)_match_\d{2})$/.test(value);
}

router.get("/my", requireTelegramAuth, async (req, res) => {
  try {
    const requestedDate = req.query.date;
    if (requestedDate && !validDate(requestedDate)) {
      return res.status(400).json({ success: false, error: "Invalid tournament date." });
    }

    const playerId = String(req.telegramUser.id);
    const today = new Date().toLocaleDateString("en-CA", {
      timeZone: "Africa/Addis_Ababa"
    });
    const tomorrowParts = today.split("-").map(Number);
    const tomorrow = new Date(Date.UTC(
      tomorrowParts[0], tomorrowParts[1] - 1, tomorrowParts[2] + 1
    )).toISOString().slice(0, 10);
    const date = requestedDate || today;
    let tournamentSnapshot = await getDatabase().ref("tournaments/" + date).get();

    if (!tournamentSnapshot.exists() && !requestedDate) {
      tournamentSnapshot = await getDatabase().ref("tournaments/" + tomorrow).get();
    }

    if (!tournamentSnapshot.exists()) {
      return res.json({
        success: true,
        tournamentDate: date,
        serverNow: Date.now(),
        matches: []
      });
    }

    const tournament = tournamentSnapshot.val();
    const tournamentDate = tournament.tournamentDate || date;
    const matchesById = tournament.matches || {};
    const results = [];

    const assignment = tournament.assignments && tournament.assignments[playerId];
    if (assignment) {
      const group = tournament.groups &&
        tournament.groups[assignment.groupId];
      if (group) {
        const matchId = "preliminary_" + assignment.groupId;
        const match = matchesById[matchId] || null;
        const scheduledAt = Number(group.scheduledAt || (match && match.scheduledAt) || 0) || null;
        results.push({
          matchId,
          tournamentDate,
          stage: "preliminary",
          roundLabel: "Preliminary Group " + assignment.groupNumber,
          groupNumber: assignment.groupNumber,
          status: match ? match.status : group.status || "scheduled",
          scheduledAt,
          boardSelectionEndsAt: match && match.boardSelectionEndsAt || null,
          nextDrawAt: match && match.nextDrawAt || null,
          boardNumber: match && match.playerBoards
            ? match.playerBoards[playerId] || null
            : null,
          winner: match && match.winner || null
        });
      }
    }

    for (const [matchId, match] of Object.entries(matchesById)) {
      if (!match || match.stage === "preliminary" ||
          !match.players || !match.players[playerId]) continue;

      results.push({
        matchId,
        tournamentDate,
        stage: match.stage,
        roundLabel: match.roundLabel || match.stage,
        matchNumber: match.matchNumber || null,
        status: match.status,
        scheduledAt: match.scheduledAt || null,
        boardSelectionEndsAt: match.boardSelectionEndsAt || null,
        nextDrawAt: match.nextDrawAt || null,
        boardNumber: match.playerBoards
          ? match.playerBoards[playerId] || null
          : null,
        winner: match.winner || null
      });
    }

    const now = Date.now();
    const matches = results.map(match => {
      let countdownPhase = null;
      let countdownTargetAt = null;

      if (match.status === "scheduled" && match.scheduledAt) {
        countdownPhase = "match_starts";
        countdownTargetAt = match.scheduledAt;
      } else if (match.status === "board_selection" && match.boardSelectionEndsAt) {
        countdownPhase = "board_selection_ends";
        countdownTargetAt = match.boardSelectionEndsAt;
      } else if (match.status === "in_progress" && match.nextDrawAt) {
        countdownPhase = "next_number";
        countdownTargetAt = match.nextDrawAt;
      }

      return {
        ...match,
        countdown: {
          phase: countdownPhase,
          targetAt: countdownTargetAt,
          remainingMs: countdownTargetAt
            ? Math.max(0, countdownTargetAt - now)
            : null
        }
      };
    }).sort((a, b) =>
      (a.scheduledAt || Number.MAX_SAFE_INTEGER) -
      (b.scheduledAt || Number.MAX_SAFE_INTEGER)
    );

    return res.json({
      success: true,
      tournamentDate,
      serverNow: now,
      matches
    });
  } catch (error) {
    console.error("Player matches lookup failed:", error);
    return res.status(500).json({
      success: false,
      error: "Unable to load your matches."
    });
  }
});

router.get("/:date/:matchId/boards", requireTelegramAuth, async (req, res) => {
  const { date, matchId } = req.params;
  if (!validDate(date) || !validMatchId(matchId)) {
    return res.status(400).json({ success: false, error: "Invalid match reference." });
  }

  const match = await getMatch(date, matchId);
  if (!match) return res.status(404).json({ success: false, error: "Match not found." });

  const playerId = String(req.telegramUser.id);
  if (!match.players || !match.players[playerId]) {
    return res.status(403).json({ success: false, error: "You are not assigned to this match." });
  }

  const selected = match.playerBoards && match.playerBoards[playerId];
  const taken = match.boardSelections || {};

  return res.json({
    success: true,
    status: match.status,
    boardSelectionEndsAt: match.boardSelectionEndsAt || null,
    selectedBoard: selected || null,
    availableBoards: Array.from({ length: 100 }, (_, index) => index + 1)
      .filter(number => !taken[String(number)] || Number(selected) === number)
  });
});

router.get("/:date/:matchId/boards/:boardNumber", requireTelegramAuth, async (req, res) => {
  const { date, matchId } = req.params;
  const boardNumber = Number(req.params.boardNumber);
  if (!validDate(date) || !validMatchId(matchId) ||
      !Number.isInteger(boardNumber) || boardNumber < 1 || boardNumber > 100) {
    return res.status(400).json({ success: false, error: "Invalid board request." });
  }

  try {
    const match = await getMatch(date, matchId);
    if (!match) return res.status(404).json({ success: false, error: "Match not found." });

    const playerId = String(req.telegramUser.id);
    if (!match.players || !match.players[playerId]) {
      return res.status(403).json({ success: false, error: "You are not assigned to this match." });
    }

    if (match.status !== "board_selection") {
      return res.status(409).json({ success: false, error: "Board preview is available during board selection." });
    }

    const owner = match.boardSelections && match.boardSelections[String(boardNumber)];
    if (owner && owner !== playerId) {
      return res.status(409).json({ success: false, error: "That board has already been selected." });
    }

    return res.json({ success: true, board: getBoard(boardNumber) });
  } catch (error) {
    console.error("Board preview failed:", error);
    return res.status(500).json({ success: false, error: "Unable to load board preview." });
  }
});

router.post("/:date/:matchId/select-board", requireTelegramAuth, async (req, res) => {
  const { date, matchId } = req.params;
  const boardNumber = Number(req.body && req.body.boardNumber);
  if (!validDate(date) || !validMatchId(matchId)) {
    return res.status(400).json({ success: false, error: "Invalid match reference." });
  }

  try {
    const result = await selectBoard({
      tournamentDate: date,
      matchId,
      playerId: String(req.telegramUser.id),
      boardNumber
    });

    return res.json({
      success: true,
      boardNumber: result.boardNumber,
      board: getBoard(result.boardNumber)
    });
  } catch (error) {
    const message = error.message || "Board selection failed.";
    const status = /not assigned/i.test(message) ? 403
      : /not found/i.test(message) ? 404
        : 400;
    return res.status(status).json({ success: false, error: message });
  }
});

// Public read-only endpoint: spectators cannot mutate match state.
router.get("/:date/:matchId/live", async (req, res) => {
  const { date, matchId } = req.params;
  if (!validDate(date) || !validMatchId(matchId)) {
    return res.status(400).json({ success: false, error: "Invalid match reference." });
  }

  try {
    const match = await getMatch(date, matchId);
    if (!match) return res.status(404).json({ success: false, error: "Match not found." });

    const players = Object.values(match.players || {}).map(player => {
      const boardNumber = match.playerBoards && match.playerBoards[player.playerId];
      return {
        playerId: player.playerId,
        displayName: player.displayName || "Player",
        boardNumber: boardNumber || null,
        board: boardNumber ? getBoard(Number(boardNumber)) : null,
        markedNumbers: (match.markedNumbers && match.markedNumbers[player.playerId]) || []
      };
    });

    return res.json({
      success: true,
      matchId: match.matchId,
      tournamentDate: match.tournamentDate,
      stage: match.stage,
      status: match.status,
      scheduledAt: match.scheduledAt,
      boardSelectionEndsAt: match.boardSelectionEndsAt || null,
      calledNumbers: match.calledNumbers || [],
      lastCalledNumber: match.lastCalledNumber || null,
      nextDrawAt: match.nextDrawAt || null,
      players,
      winner: match.winner || null,
      gameStartedAt: match.gameStartedAt || null,
      gameFinishedAt: match.gameFinishedAt || null
    });
  } catch (error) {
    console.error("Spectator match fetch failed:", error);
    return res.status(500).json({ success: false, error: "Unable to load live match." });
  }
});

module.exports = router;
