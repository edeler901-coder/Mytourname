const express = require("express");
const crypto = require("crypto");

const ROOT = "playBingo";
const GAME = ROOT + "/game";
const LOBBY_MS = 30000;
const DRAW_INTERVAL_MS = 4000;
const HOUSE_PER_CARTELA = 0;
const PRIZE_PER_CARTELA = 0;
const TOTAL_PER_CARTELA = 0;

const { ensurePlayBingoCatalog } = require("../services/playBingoBoardCatalog");

function gameView(game) {
  if (!game) return null;
  return {
    ...game,
    players: game.players || {},
    usedBoards: game.usedBoards || {},
    calledNumbers: game.calledNumbers || []
  };
}

async function ensureGame(db) {
  const now = Date.now();
  const fresh = {
    matchId: "PB-" + now + "-" + crypto.randomBytes(4).toString("hex"),
    status: "waiting",
    createdAt: now,
    players: {},
    usedBoards: {},
    calledNumbers: [],
    currentCall: null,
    countdownEndsAt: null,
    startedAt: null,
    completedAt: null,
    prizePool: 0,
    houseAmount: 0,
    totalCartelas: 0,
    winner: null,
    winningPrize: 0
  };
  const result = await db.ref(GAME).transaction(current => {
    if (current && ["waiting", "countdown", "inprogress"].includes(current.status)) return current;
    return fresh;
  });
  if (!result.committed && !result.snapshot.exists()) throw new Error("Unable to create the shared Play Bingo game.");
  return gameView(result.snapshot.val());
}

async function getCurrentMatch(db) {
  return gameView((await db.ref(GAME).once("value")).val());
}

async function creditHouse(db, gameId) {
  const game = await getCurrentMatch(db);
  if (!game || game.matchId !== gameId) return;
  const amount = Number(game.houseAmount || 0);
  if (amount <= 0) return;
  await db.ref(ROOT + "/house").transaction(h => {
    h = h || {};
    h.settlements = h.settlements || {};
    if (h.settlements[gameId]) return h;
    h.balance = Number(h.balance || 0) + amount;
    h.settlements[gameId] = { amount, status: "paid", paidAt: Date.now() };
    return h;
  });
}

async function settleWinner(db, gameId, winnerId, prize) {
  const ref = db.ref(ROOT + "/settlements/" + gameId);
  const hold = await ref.transaction(x => x || {
    winnerId, prize: Number(prize || 0), status: "pending", createdAt: Date.now()
  });
  const settlement = hold.snapshot.val();
  if (settlement.status === "paid") return;
  if (settlement.winnerId !== winnerId) throw new Error("Settlement winner mismatch.");
  const amount = Number(prize || 0);
  if (amount > 0) {
    const result = await db.ref("players/" + winnerId).transaction(player => {
      if (!player) return;
      player.playBingoPayouts = player.playBingoPayouts || {};
      if (player.playBingoPayouts[gameId]) return player;
      player.balance = Number(player.balance || 0) + amount;
      player.playBingoPayouts[gameId] = { amount, createdAt: Date.now() };
      player.transactions = player.transactions || {};
      player.transactions["play-bingo-" + gameId] = {
        type: "play_bingo_prize", amount, status: "completed", createdAt: Date.now()
      };
      return player;
    });
    if (!result.committed) throw new Error("Winner prize credit failed.");
  }
  await ref.update({ status: "paid", paidAt: Date.now() });
}

function createRoutes({ db, requireTelegramAuth, getPlayerDisplayName }) {
  const router = express.Router();

  async function board(number) {
    if (number > 100) await ensurePlayBingoCatalog(db);
    let entry = (await db.ref("gameConfig/playBingoBoardCatalog/" + number).once("value")).val();
    if (!entry && number <= 100) {
      entry = (await db.ref("gameConfig/boardCatalog/" + number).once("value")).val();
    }
    const card = entry && entry.card;
    const letters = ["B", "I", "N", "G", "O"];
    if (!card || !letters.every(letter => Array.isArray(card[letter]) && card[letter].length === 5)) {
      throw new Error("Cartela " + number + " is unavailable.");
    }
    return {
      boardNumber: number,
      rows: Array.from({ length: 5 }, (_, row) => letters.map(letter => Number(card[letter][row])))
    };
  }

  router.post("/api/play-bingo/join", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      const numbers = [...new Set((Array.isArray(req.body?.boardNumbers) ? req.body.boardNumbers : []).map(Number))];
      if (!numbers.length || numbers.length > 100 || numbers.some(n => !Number.isInteger(n) || n < 1 || n > 200)) {
        return res.status(400).json({ success: false, error: "Choose valid cartelas before joining." });
      }
      const boards = {};
      for (const number of numbers) boards[number] = await board(number);

      const account = (await db.ref("players/" + playerId).once("value")).val() || {};
      const displayName = await getPlayerDisplayName({
        telegramId: playerId, displayName: account.displayName, username: account.username
      });
      const game = await ensureGame(db);
      if (game.status === "inprogress") {
        if (game.players[playerId]) return res.json({ success: true, match: game });
        return res.status(409).json({ success: false, error: "The game has already started. Join the next game." });
      }
      let reason = null;
      const result = await db.ref(GAME).transaction(current => {
        reason = null;
        if (!current || !["waiting", "countdown"].includes(current.status) ||
            (current.status === "countdown" && Date.now() >= Number(current.countdownEndsAt || 0))) {
          reason = "The game is starting. Please join the next game.";
          return;
        }
        current.players = current.players || {};
        current.usedBoards = current.usedBoards || {};
        if (current.players[playerId]) return current;
        if (numbers.some(number => current.usedBoards[number])) {
          reason = "One of those cartelas is already in use in this game.";
          return;
        }
        current.players[playerId] = {
          telegramId: playerId,
          displayName,
          boardNumbers: numbers,
          boards,
          joinedAt: Date.now()
        };
        numbers.forEach(number => { current.usedBoards[number] = playerId; });
        if (Object.keys(current.players).length >= 2 && current.status === "waiting") {
          current.status = "countdown";
          current.countdownEndsAt = Date.now() + LOBBY_MS;
        }
        return current;
      });
      const saved = gameView(result.snapshot.val());
      if (reason) return res.status(409).json({ success: false, error: reason });
      if (!result.committed && !saved?.players?.[playerId]) {
        return res.status(409).json({ success: false, error: "Unable to join the shared game. Please retry." });
      }
      return res.json({ success: true, match: saved });
    } catch (error) {
      console.error("Play Bingo join failed:", error);
      return res.status(500).json({ success: false, error: error.message || "Unable to join Play Bingo." });
    }
  });

  router.post("/api/play-bingo/add-cartelas", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      const numbers = [...new Set((Array.isArray(req.body?.boardNumbers) ? req.body.boardNumbers : []).map(Number))];
      if (!numbers.length || numbers.some(n => !Number.isInteger(n) || n < 1 || n > 200)) {
        return res.status(400).json({ success: false, error: "Choose valid cartelas." });
      }
      const boards = {};
      for (const number of numbers) boards[number] = await board(number);
      let reason = null;
      const result = await db.ref(GAME).transaction(current => {
        reason = null;
        const player = current?.players?.[playerId];
        if (!player || !["waiting", "countdown"].includes(current.status) ||
            (current.status === "countdown" && Date.now() >= Number(current.countdownEndsAt || 0))) {
          reason = "Cartelas are locked because the game is starting.";
          return;
        }
        if (numbers.every(number => (player.boardNumbers || []).includes(number))) return current;
        if (numbers.some(number => current.usedBoards?.[number] || (player.boardNumbers || []).includes(number))) {
          reason = "A selected cartela is already in use.";
          return;
        }
        player.boardNumbers = [...(player.boardNumbers || []), ...numbers];
        player.boards = player.boards || {};
        current.usedBoards = current.usedBoards || {};
        numbers.forEach(number => {
          player.boards[number] = boards[number];
          current.usedBoards[number] = playerId;
        });
        return current;
      });
      if (reason) return res.status(409).json({ success: false, error: reason });
      if (!result.committed) return res.status(409).json({ success: false, error: "Unable to reserve cartelas." });
      return res.json({ success: true, match: gameView(result.snapshot.val()) });
    } catch (error) {
      console.error("Play Bingo add cartelas failed:", error);
      return res.status(500).json({ success: false, error: error.message || "Unable to add cartelas." });
    }
  });

  router.get("/api/play-bingo/state", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      const game = await getCurrentMatch(db);
      const joined = !!game?.players?.[playerId];
      return res.json({ success: true, joined, match: game });
    } catch (error) {
      console.error("Play Bingo state failed:", error);
      return res.status(500).json({ success: false, error: "Unable to load the Play Bingo game." });
    }
  });

  router.post("/api/play-bingo/claim", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      let claim = null;
      const result = await db.ref(GAME).transaction(current => {
        claim = null;
        const player = current?.players?.[playerId];
        if (!current || current.status !== "inprogress" || !player) return;
        const patterns = [];
        for (let i = 0; i < 5; i++) {
          patterns.push(
            Array.from({ length: 5 }, (_, column) => [i, column]),
            Array.from({ length: 5 }, (_, row) => [row, i])
          );
        }
        patterns.push(
          [[0, 0], [1, 1], [2, 2], [3, 3], [4, 4]],
          [[0, 4], [1, 3], [2, 2], [3, 1], [4, 0]],
          [[0, 0], [0, 4], [4, 0], [4, 4]]
        );
        const called = new Set(current.calledNumbers || []);
        const marked = req.body?.markedNumbers || {};
        const won = (player.boardNumbers || []).some(number => {
          const card = player.boards?.[number];
          return card?.rows && patterns.some(pattern => pattern.every(([row, column]) =>
            (row === 2 && column === 2) ||
            (called.has(Number(card.rows[row][column])) && marked[number + ":" + row + ":" + column] === true)
          ));
        });
        if (!won) {
          claim = { valid: false };
          return;
        }
        current.status = "completed";
        current.completedAt = Date.now();
        current.winner = { telegramId: playerId, displayName: player.displayName };
        current.winningPrize = Number(current.prizePool || 0);
        claim = { valid: true, gameId: current.matchId, prize: current.winningPrize };
        return current;
      });
      if (!result.committed || !claim) {
        return res.status(409).json({ success: false, error: "BINGO could not be confirmed. Keep playing." });
      }
      if (!claim.valid) return res.status(400).json({ success: false, error: "No valid winning pattern yet." });
      await creditHouse(db, claim.gameId);
      await settleWinner(db, claim.gameId, playerId, claim.prize);
      const completed = gameView(result.snapshot.val());
      await db.ref(ROOT + "/history/" + claim.gameId).set({
        matchId: claim.gameId,
        status: "completed",
        winner: completed.winner,
        winningPrize: claim.prize,
        prizePool: completed.prizePool,
        houseAmount: completed.houseAmount,
        completedAt: completed.completedAt,
        playerCount: Object.keys(completed.players).length
      });
      return res.json({ success: true, winner: true, prize: claim.prize });
    } catch (error) {
      console.error("Play Bingo claim failed:", error);
      return res.status(500).json({ success: false, error: "Unable to validate BINGO." });
    }
  });

  return router;
}

module.exports = {
  createRoutes,
  creditHouse,
  settleWinner,
  HOUSE_PER_CARTELA,
  PRIZE_PER_CARTELA,
  TOTAL_PER_CARTELA,
  LOBBY_MS,
  DRAW_INTERVAL_MS,
  GAME_PATH: GAME,
  getCurrentMatch
};
