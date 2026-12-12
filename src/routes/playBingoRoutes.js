const express = require("express");
const crypto = require("crypto");
const { ensurePlayBingoCatalog, formatBoards } = require("../services/playBingoBoardCatalog");

const ROOT = "playBingo";
const MATCH_PATH = ROOT + "/currentMatch";
const LOBBY_MS = 30000;
const DRAW_INTERVAL_MS = 4000;
const HOUSE_PER_CARTELA = 0;
const PRIZE_PER_CARTELA = 0;
const TOTAL_PER_CARTELA = 0;

function emptyMatch(id, now) {
  return {
    info: { matchId: id, createdAt: now },
    state: {
      status: "waiting",
      createdAt: now,
      countdownEndsAt: null,
      startedAt: null,
      completedAt: null,
      lastCallAt: null,
      currentCall: null,
      calledNumbers: [],
      prizePool: 0,
      houseAmount: 0,
      totalCartelas: 0,
      winner: null,
      winningPrize: 0
    },
    participants: {},
    usedBoards: {},
    calledNumbers: []
  };
}

function presentMatch(raw) {
  if (!raw) return null;
  return {
    ...raw.info,
    ...raw.state,
    matchId: raw.info?.matchId || null,
    players: raw.participants || {},
    usedBoards: raw.usedBoards || {},
    calledNumbers: raw.calledNumbers || raw.state?.calledNumbers || []
  };
}

async function getCurrentMatch(db) {
  return presentMatch((await db.ref(MATCH_PATH).once("value")).val());
}

async function loadBoards(db, numbers) {
  if (numbers.some(n => n > 100)) await ensurePlayBingoCatalog(db);
  const catalog = {};
  for (const n of numbers) {
    let entry = (await db.ref("gameConfig/playBingoBoardCatalog/" + n).once("value")).val();
    if (!entry && n <= 100) {
      entry = (await db.ref("gameConfig/boardCatalog/" + n).once("value")).val();
    }
    if (!entry?.card) throw new Error("Cartela " + n + " is unavailable.");
    catalog[String(n)] = entry;
  }
  const result = {};
  for (const n of numbers) {
    const entry = catalog[String(n)];
    const card = entry.card;
    const letters = ["B", "I", "N", "G", "O"];
    if (!letters.every(letter => Array.isArray(card[letter]) && card[letter].length === 5)) {
      throw new Error("Cartela " + n + " is unavailable.");
    }
    result[n] = {
      boardNumber: n,
      rows: Array.from({ length: 5 }, (_, row) => letters.map(letter => Number(card[letter][row])))
    };
  }
  return result;
}

function validNumbers(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map(Number))];
}

function createRoutes({ db, requireTelegramAuth, getPlayerDisplayName }) {
  const router = express.Router();

  router.post("/api/play-bingo/join", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      const numbers = validNumbers(req.body?.boardNumbers);
      if (!numbers.length || numbers.length > 100 ||
          numbers.some(n => !Number.isInteger(n) || n < 1 || n > 200)) {
        return res.status(400).json({ success: false, error: "Choose valid cartelas before joining." });
      }

      const boards = await loadBoards(db, numbers);
      const account = (await db.ref("players/" + playerId).once("value")).val() || {};
      const displayName = await getPlayerDisplayName({
        telegramId: playerId,
        displayName: account.displayName,
        username: account.username
      });
      const newId = "PB-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex");
      const now = Date.now();
      let reason = null;

      const result = await db.ref(MATCH_PATH).transaction(match => {
        reason = null;
        if (!match || ["completed", "cancelled"].includes(match.state?.status)) {
          match = emptyMatch(newId, now);
        }
        if (!["waiting", "countdown"].includes(match.state?.status)) {
          reason = "A game is already in progress. Please wait until it finishes.";
          return;
        }

        match.participants = match.participants || {};
        match.usedBoards = match.usedBoards || {};
        if (match.participants[playerId]) {
          reason = "You have already joined this match.";
          return match;
        }
        if (numbers.some(n => match.usedBoards[String(n)] || match.usedBoards[n])) {
          reason = "One of those cartelas is already in use in this match.";
          return;
        }

        match.participants[playerId] = {
          telegramId: playerId,
          displayName: displayName || account.displayName || account.username || "Player",
          boardNumbers: numbers,
          boards,
          joinedAt: Date.now()
        };
        numbers.forEach(n => { match.usedBoards[String(n)] = playerId; });

        if (Object.keys(match.participants).length >= 2 && match.state.status === "waiting") {
          match.state.status = "countdown";
          match.state.countdownEndsAt = Date.now() + LOBBY_MS;
        }
        return match;
      });

      const saved = result.snapshot.val();
      if (reason && reason !== "You have already joined this match.") {
        return res.status(409).json({ success: false, error: reason });
      }
      if (!saved?.participants?.[playerId]) {
        return res.status(409).json({ success: false, error: "The server could not confirm your cartela reservation." });
      }
      return res.json({ success: true, match: presentMatch(saved) });
    } catch (error) {
      console.error("Play Bingo join failed:", error);
      return res.status(500).json({ success: false, error: error.message || "Unable to join Play Bingo." });
    }
  });

  router.get("/api/play-bingo/state", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      const match = await getCurrentMatch(db);
      if (!match || !match.players?.[playerId]) {
        return res.json({ success: true, joined: false, match: null });
      }
      return res.json({ success: true, joined: true, match });
    } catch (error) {
      console.error("Play Bingo state failed:", error);
      return res.status(500).json({ success: false, error: "Unable to load the Play Bingo match." });
    }
  });

  router.post("/api/play-bingo/start", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      const matchId = String(req.body?.matchId || "");
      if (!matchId) return res.status(400).json({ success: false, error: "Match ID is required." });
      let reason = null;
      const result = await db.ref(MATCH_PATH).transaction(match => {
        reason = null;
        if (!match || match.info?.matchId !== matchId) {
          reason = "Match not found.";
          return;
        }
        if (!match.participants?.[playerId]) {
          reason = "You are not a participant in this match.";
          return;
        }
        if (match.state.status === "inprogress") return match;
        if (match.state.status !== "countdown") {
          reason = "This match is not counting down.";
          return;
        }
        if (Date.now() < Number(match.state.countdownEndsAt || 0)) {
          reason = "The countdown has not reached zero.";
          return;
        }
        if (Object.keys(match.participants || {}).length < 2) {
          match.state.status = "waiting";
          match.state.countdownEndsAt = null;
          reason = "Not enough players remain.";
          return match;
        }
        const total = Object.values(match.participants).reduce((sum, p) => sum + (p.boardNumbers || []).length, 0);
        match.state.status = "inprogress";
        match.state.startedAt = Date.now();
        match.state.lastCallAt = Date.now();
        match.state.totalCartelas = total;
        match.state.prizePool = total * PRIZE_PER_CARTELA;
        match.state.houseAmount = total * HOUSE_PER_CARTELA;
        match.state.currentCall = null;
        match.state.calledNumbers = [];
        match.calledNumbers = [];
        return match;
      });
      const saved = result.snapshot.val();
      if (saved?.info?.matchId === matchId && saved.state?.status === "inprogress") {
        return res.json({ success: true, started: true, status: "inprogress", matchId });
      }
      return res.status(409).json({ success: false, status: saved?.state?.status || null, error: reason || "Unable to start this match." });
    } catch (error) {
      console.error("Play Bingo start failed:", error);
      return res.status(500).json({ success: false, error: "Unable to start Play Bingo." });
    }
  });

  router.post("/api/play-bingo/add-cartelas", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      const numbers = validNumbers(req.body?.boardNumbers);
      if (!numbers.length || numbers.some(n => !Number.isInteger(n) || n < 1 || n > 200)) {
        return res.status(400).json({ success: false, error: "Choose valid cartelas." });
      }
      const boards = await loadBoards(db, numbers);
      let reason = null;
      const result = await db.ref(MATCH_PATH).transaction(match => {
        reason = null;
        const player = match?.participants?.[playerId];
        if (!match || !player || !["waiting", "countdown"].includes(match.state?.status)) {
          reason = "Cartelas are locked after the game starts.";
          return;
        }
        match.usedBoards = match.usedBoards || {};
        if (numbers.some(n => match.usedBoards[String(n)] || (player.boardNumbers || []).includes(n))) {
          reason = "A selected cartela is already in use.";
          return;
        }
        player.boardNumbers = player.boardNumbers || [];
        player.boards = player.boards || {};
        numbers.forEach(n => {
          player.boardNumbers.push(n);
          player.boards[n] = boards[n];
          match.usedBoards[String(n)] = playerId;
        });
        match.state.totalCartelas = Object.values(match.participants || {}).reduce((sum, p) => sum + (p.boardNumbers || []).length, 0);
        return match;
      });
      if (reason) return res.status(409).json({ success: false, error: reason });
      const saved = result.snapshot.val();
      if (!saved?.participants?.[playerId]) {
        return res.status(409).json({ success: false, error: "Unable to reserve additional cartelas." });
      }
      return res.json({ success: true, match: presentMatch(saved) });
    } catch (error) {
      console.error("Play Bingo add cartelas failed:", error);
      return res.status(500).json({ success: false, error: error.message || "Unable to add cartelas." });
    }
  });

  router.post("/api/play-bingo/leave", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      let outcome = { left: false };
      const result = await db.ref(MATCH_PATH).transaction(match => {
        outcome = { left: false };
        const player = match?.participants?.[playerId];
        if (!match || !player || !["waiting", "countdown", "inprogress"].includes(match.state?.status)) return match;
        const status = match.state.status;
        delete match.participants[playerId];
        (player.boardNumbers || []).forEach(n => {
          if (match.usedBoards?.[String(n)] === playerId) delete match.usedBoards[String(n)];
        });
        const remaining = Object.keys(match.participants || {}).length;
        if (status === "countdown" && remaining < 2) {
          match.state.status = "waiting";
          match.state.countdownEndsAt = null;
        }
        if (remaining === 0) {
          match.state.status = "cancelled";
          match.state.completedAt = Date.now();
        }
        outcome = { left: true, status: match.state.status, remaining };
        return match;
      });
      if (!result.committed && !outcome.left) {
        return res.status(409).json({ success: false, error: "Unable to leave this match." });
      }
      return res.json({ success: true, ...outcome });
    } catch (error) {
      console.error("Play Bingo leave failed:", error);
      return res.status(500).json({ success: false, error: "Unable to leave this game." });
    }
  });

  router.post("/api/play-bingo/claim", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      const marked = req.body?.markedNumbers || {};
      let claim = null;
      const result = await db.ref(MATCH_PATH).transaction(match => {
        claim = null;
        const player = match?.participants?.[playerId];
        if (!match || match.state?.status !== "inprogress" || !player) return;
        const called = new Set(match.calledNumbers || []);
        const corners = [[0, 0], [0, 4], [4, 0], [4, 4]];
        const won = (player.boardNumbers || []).some(number => {
          const board = player.boards?.[number];
          if (!board?.rows) return false;
          return corners.every(([row, col]) => {
            const key = number + ":" + row + ":" + col;
            const value = Number(board.rows[row]?.[col]);
            return marked[key] === true && called.has(value);
          });
        });
        if (!won) {
          claim = { valid: false };
          return;
        }
        match.state.status = "completed";
        match.state.completedAt = Date.now();
        match.state.winner = { telegramId: playerId, displayName: player.displayName || "Winner" };
        match.state.winningPrize = 0;
        claim = { valid: true, matchId: match.info.matchId, prize: 0 };
        return match;
      });
      if (!result.committed || !claim) {
        return res.status(409).json({ success: false, error: "BINGO could not be confirmed. Keep playing." });
      }
      if (!claim.valid) return res.status(400).json({ success: false, error: "The four corners have not all been called and marked." });

      const saved = result.snapshot.val();
      await db.ref(ROOT + "/history/" + claim.matchId).set({
        matchId: claim.matchId,
        status: "completed",
        winner: saved.state.winner,
        winningPrize: 0,
        prizePool: 0,
        houseAmount: 0,
        completedAt: saved.state.completedAt,
        playerCount: Object.keys(saved.participants || {}).length
      });
      return res.json({ success: true, winner: true, prize: 0 });
    } catch (error) {
      console.error("Play Bingo claim failed:", error);
      return res.status(500).json({ success: false, error: "Unable to validate BINGO." });
    }
  });

  return router;
}

module.exports = {
  createRoutes,
  getCurrentMatch,
  presentMatch,
  MATCH_PATH,
  LOBBY_MS,
  DRAW_INTERVAL_MS,
  HOUSE_PER_CARTELA,
  PRIZE_PER_CARTELA,
  TOTAL_PER_CARTELA
};
