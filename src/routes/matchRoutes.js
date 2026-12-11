const express = require("express");
const { ensurePlayBingoCatalog, formatBoards } = require("../services/playBingoBoardCatalog");

function createRoutes(dependencies) {
  const {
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
  } = dependencies;
  const router = express.Router();

router.get("/api/matches/my", requireTelegramAuth, async (req, res) => {
  try {
    const playerId = String(req.telegramUser.id);
    const tournamentDate = getCurrentTournamentDate();
    const assignmentSnapshot = await db
      .ref("tournaments/" + tournamentDate + "/playerAssignments/" + playerId)
      .once("value");
    const assignment = assignmentSnapshot.val();

    if (!assignment || !assignment.matchId) {
      const completedMatch = await getLatestCompletedPlayerMatch(playerId);
      return res.json({
        success: true,
        tournamentDate,
        serverNow: Date.now(),
        matches: completedMatch ? [completedMatch] : []
      });
    }

    const matchSnapshot = await db
      .ref("tournaments/" + tournamentDate + "/matches/" + assignment.matchId)
      .once("value");
    const match = matchSnapshot.val();

    if (!match || !Array.isArray(match.players) ||
        !match.players.some(player => String(player.telegramId) === playerId)) {
      const completedMatch = await getLatestCompletedPlayerMatch(playerId);
      return res.json({
        success: true,
        tournamentDate,
        serverNow: Date.now(),
        matches: completedMatch ? [completedMatch] : []
      });
    }

    const status = String(match.status || "scheduled").toLowerCase();
    const scheduledAt = match.scheduledAt
      ? new Date(match.scheduledAt).getTime()
      : null;
    const boardSelectionEndsAt = Number(match.selectionEndsAt || 0) || null;
    const lastCalledAt = Number(match.lastCalledNumber && match.lastCalledNumber.calledAt || 0);
    const nextDrawAt = status === "in_progress"
      ? (lastCalledAt || Number(match.startedAt || match.boardsLockedAt || 0) || Date.now()) + 5000
      : null;
    const playerBoard = match.boardSelection &&
      match.boardSelection.playerBoards
      ? match.boardSelection.playerBoards[playerId] || null
      : null;

    let countdownPhase = null;
    let countdownTargetAt = null;
    if (status === "scheduled" && Number.isFinite(scheduledAt)) {
      countdownPhase = "match_starts";
      countdownTargetAt = scheduledAt;
    } else if (status === "board_selection" && boardSelectionEndsAt) {
      countdownPhase = "board_selection_ends";
      countdownTargetAt = boardSelectionEndsAt;
    } else if (status === "in_progress" && nextDrawAt) {
      countdownPhase = "next_number";
      countdownTargetAt = nextDrawAt;
    }

    const winnerPlayer = match.winner
      ? match.players.find(player =>
          String(player.telegramId) === String(match.winner.telegramId)
        )
      : null;
    const winnerName = match.winner
      ? (winnerPlayer ? await getPlayerDisplayName(winnerPlayer) : "Winner")
      : null;
    const winnerBoardNumber = match.winner
      ? Number(match.winner.boardNumber || match.boardSelection?.playerBoards?.[String(match.winner.telegramId)] || 0)
      : 0;
    let winnerCard = match.winner && match.winner.card ? match.winner.card : null;
    if (!winnerCard && winnerBoardNumber) {
      const winnerBoardSnapshot = await db
        .ref("gameConfig/boardCatalog/" + winnerBoardNumber)
        .once("value");
      winnerCard = winnerBoardSnapshot.val()?.card || null;
    }

    const now = Date.now();
    const isWinner = Boolean(match.winner && String(match.winner.telegramId) === playerId);
    const playerMatch = {
      matchId: match.matchId,
      tournamentDate,
      stage: match.roundKey || "preliminary",
      roundLabel: match.roundLabel ||
        (match.groupNumber ? "Preliminary Group " + match.groupNumber : "Tournament Match"),
      groupNumber: match.groupNumber || null,
      matchNumber: match.matchNumber || null,
      status,
      result: status === "completed" ? (isWinner ? "won" : "lost") : null,
      scheduledAt: Number.isFinite(scheduledAt) ? scheduledAt : null,
      boardSelectionEndsAt,
      nextDrawAt,
      boardNumber: playerBoard,
      winner: winnerName ? {
        displayName: winnerName,
        boardNumber: winnerBoardNumber || null,
        card: winnerCard,
        isYou: isWinner
      } : null,
      drawnNumbers: Array.isArray(match.drawnNumbers) ? match.drawnNumbers : [],
      countdown: {
        phase: countdownPhase,
        targetAt: countdownTargetAt,
        remainingMs: countdownTargetAt
          ? Math.max(0, countdownTargetAt - now)
          : null
      }
    };

    return res.json({
      success: true,
      tournamentDate,
      serverNow: now,
      matches: [playerMatch]
    });
  } catch (error) {
    console.error("My matches lookup failed:", error);
    return res.status(500).json({
      success: false,
      error: "Unable to load your matches."
    });
  }
});

// Play Bingo uses its own catalog so the tournament's 1–100 board system stays unchanged.
router.get("/api/player/boards", async (req, res) => {
  try {
    const snapshot = await db.ref("gameConfig/boardCatalog").once("value");
    const catalog = snapshot.val();
    if (!catalog) {
      return res.status(503).json({ success: false, error: "The original cartela catalog is not ready." });
    }
    const boards = {};
    const letters = ["B", "I", "N", "G", "O"];
    for (let number = 1; number <= 100; number += 1) {
      const entry = catalog[String(number)];
      const card = entry && entry.card;
      if (!card || !letters.every(letter => Array.isArray(card[letter]) && card[letter].length === 5)) {
        return res.status(503).json({ success: false, error: "The original 1–100 cartela catalog is incomplete." });
      }
      boards[String(number)] = {
        boardNumber: number,
        rows: Array.from({ length: 5 }, (_, row) => letters.map(letter => Number(card[letter][row])))
      };
    }
    res.set("Cache-Control", "public, max-age=86400");
    return res.json({ success: true, boards });
  } catch (error) {
    console.error("Play Bingo 1–100 catalog lookup failed:", error);
    return res.status(503).json({ success: false, error: "Unable to load cartelas 1–100." });
  }
});

router.get("/api/player/boards/additional", async (req, res) => {
  try {
    const catalog = await ensurePlayBingoCatalog(db);
    const boards = formatBoards(catalog, 101, 200);
    res.set("Cache-Control", "public, max-age=86400");
    return res.json({ success: true, boards });
  } catch (error) {
    console.error("Play Bingo additional cartela lookup failed:", error);
    return res.status(503).json({ success: false, error: "Unable to load cartelas 101–200." });
  }
});

// Load player's game room

router.get("/api/player/match", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);

    const { tournamentDate, group } =
      await getPlayerMatch(telegramId);

    const state = await getMatchState(
      tournamentDate,
      group.matchId
    );

    if (!state) {
      return res.json({
        success: true,
        ready: false,
        message: "Your match is being prepared."
      });
    }

    const selection = await getBoardSelectionState(
      tournamentDate,
      group.matchId,
      telegramId
    );

    let card = null;

    if (selection.selectedBoardNumber) {
      card = await getPlayerCard(
        tournamentDate,
        group.matchId,
        telegramId
      );
    }

    return res.json({
      success: true,
      ready: true,
      playerName: await getPlayerDisplayName({
        telegramId,
        isSimulator: false,
        firstName: req.telegramUser.first_name,
        username: req.telegramUser.username
      }),
      match: {
        matchId: state.matchId,
        groupNumber: state.groupNumber,
        roundKey: state.roundKey,
        roundLabel: state.roundLabel,
        matchNumber: state.matchNumber,
        scheduledAt: state.scheduledAt,
        status: state.status,
        selectionStartedAt: state.selectionStartedAt,
        selectionEndsAt: state.selectionEndsAt,
        playerCount: Array.isArray(state.players)
          ? state.players.length
          : 0,
        selectedBoardCount: state.selectedBoardCount,
        drawnNumbers: state.drawnNumbers,
        lastCalledNumber: state.lastCalledNumber,
        remainingNumbers: state.remainingNumbers,
        winner: state.winner
      },
      selection,
      card
    });

  } catch (error) {
    console.error("Game room error:", error);

    return res.status(400).json({
      success: false,
      error: error.message
    });
  }
});

// Select or change player's board

router.post("/api/player/select-board", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);
    const boardNumber = Number(req.body.boardNumber);

    const { tournamentDate, group } =
      await getPlayerMatch(telegramId);

    await selectBoard(
      tournamentDate,
      group.matchId,
      telegramId,
      boardNumber
    );

    const selection = await getBoardSelectionState(
      tournamentDate,
      group.matchId,
      telegramId
    );

    return res.json({
      success: true,
      selection
    });

  } catch (error) {
    console.error("Board selection error:", error);

    return res.status(400).json({
      success: false,
      error: error.message
    });
  }
});

// Save a real player's manual board mark. Spectators cannot access this route.

router.post("/api/player/mark", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);
    const number = Number(req.body.number);
    const marked = req.body.marked === true;
    const { tournamentDate, group } = await getPlayerMatch(telegramId);
    const markedNumbers = await setPlayerMark(
      tournamentDate, group.matchId, telegramId, number, marked
    );
    return res.json({ success: true, markedNumbers });
  } catch (error) {
    console.error("Player mark error:", error);
    return res.status(400).json({ success: false, error: error.message });
  }
});

// Claim Bingo

router.post("/api/player/claim-bingo", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);

    const { tournamentDate, group } =
      await getPlayerMatch(telegramId);

    const winner = await claimWinner(
      tournamentDate,
      group.matchId,
      telegramId
    );

    return res.json({
      success: true,
      winner
    });

  } catch (error) {
    console.error("Bingo claim error:", error);

    return res.status(400).json({
      success: false,
      error: error.message
    });
  }
});


// Secure SMS forwarder endpoint. The phone app must send JSON with { "message": "full SMS text" }
// and the header x-forwarder-secret matching SMS_FORWARDER_SECRET in Render.
  return router;
}

module.exports = { createRoutes };
