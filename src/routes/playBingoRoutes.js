const express = require("express");
const crypto = require("crypto");

const HOUSE_PER_CARTELA = 2;
const PRIZE_PER_CARTELA = 8;
const TOTAL_PER_CARTELA = HOUSE_PER_CARTELA + PRIZE_PER_CARTELA;
const LOBBY_MS = 30000;
const DRAW_INTERVAL_MS = 4000;
const MATCH_PATH = "playBingo/activeMatch";
const { ensurePlayBingoCatalog } = require("../services/playBingoBoardCatalog");

function createRoutes({ db, requireTelegramAuth, getPlayerDisplayName }) {
  const router = express.Router();

  async function chargePlayer(playerId, matchId, amount, wallet, operationId) {
    const cost = Number(amount);
    if (!Number.isFinite(cost) || cost <= 0 || !["balance", "bonusBalance"].includes(wallet)) return false;
    const result = await db.ref("players/" + playerId).transaction(account => {
      if (!account) return;
      account.playBingoDebits = account.playBingoDebits || {};
      const debit = account.playBingoDebits[matchId] || { amount: 0, wallet, operations: {} };
      debit.operations = debit.operations || {};
      if (debit.operations[operationId]) return account;
      if (debit.wallet !== wallet) return;
      const balance = Number(account[wallet] || 0);
      if (balance < cost) return;
      account[wallet] = balance - cost;
      debit.amount = Number(debit.amount || 0) + cost;
      debit.operations[operationId] = { amount: cost, createdAt: Date.now() };
      debit.createdAt = Date.now();
      account.playBingoDebits[matchId] = debit;
      account.transactions = account.transactions || {};
      account.transactions["play-bingo-stake-" + matchId] = {
        type: "play_bingo_stake", amount: debit.amount, status: "completed", createdAt: Date.now()
      };
      return account;
    });
    const saved = result.snapshot.val();
    return result.committed && !!(saved && saved.playBingoDebits && saved.playBingoDebits[matchId] &&
      saved.playBingoDebits[matchId].operations && saved.playBingoDebits[matchId].operations[operationId]);
  }

  async function getCatalogBoard(number) {
    if (number > 100) await ensurePlayBingoCatalog(db);
    const snap = await db.ref("gameConfig/playBingoBoardCatalog/" + number).once("value");
    let entry = snap.val();
    if (!entry && number <= 100) {
      const original = await db.ref("gameConfig/boardCatalog/" + number).once("value");
      entry = original.val();
    }
    const card = entry && entry.card;
    const letters = ["B", "I", "N", "G", "O"];
    if (!card || !letters.every(letter => Array.isArray(card[letter]) && card[letter].length === 5)) {
      throw new Error("Cartela " + number + " is unavailable.");
    }
    return { boardNumber: number, rows: Array.from({ length: 5 }, (_, row) => letters.map(letter => Number(card[letter][row]))) };
  }

  router.post("/api/play-bingo/join", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      const numbers = [...new Set((Array.isArray(req.body && req.body.boardNumbers) ? req.body.boardNumbers : []).map(Number))];
      if (!numbers.length || numbers.length > 100 || numbers.some(n => !Number.isInteger(n) || n < 1 || n > 200)) {
        return res.status(400).json({ success: false, error: "Choose valid cartelas before joining." });
      }
      const boards = {};
      for (const number of numbers) boards[number] = await getCatalogBoard(number);
      const cost = numbers.length * TOTAL_PER_CARTELA;
      const account = (await db.ref("players/" + playerId).once("value")).val() || {};
      const main = Number(account.balance || 0);
      const bonus = Number(account.bonusBalance || 0);
      const wallet = main >= cost ? "balance" : bonus >= cost ? "bonusBalance" : null;
      if (!wallet) return res.status(400).json({ success: false, error: "One wallet must cover the full stake of " + cost + " Br. Wallets cannot be combined." });

      const name = await getPlayerDisplayName({ telegramId: playerId, displayName: account.displayName, username: account.username });
      const now = Date.now();
      const matchRef = db.ref(MATCH_PATH);
      let rejection = null;
      const result = await matchRef.transaction(match => {
        rejection = null;
        if (!match || match.status === "completed") {
          match = { matchId: "PB-" + now + "-" + crypto.randomBytes(3).toString("hex"), status: "waiting", players: {}, usedBoards: {}, calledNumbers: [], currentCall: null, createdAt: now, countdownEndsAt: null, startedAt: null, completedAt: null, prizePool: 0, houseAmount: 0 };
        }
        if (match.status !== "waiting" && match.status !== "countdown") {
          rejection = "The game has already started. Join the next match.";
          return;
        }
        if (match.players[playerId]) {
          rejection = "You have already joined this match.";
          return;
        }
        if (numbers.some(number => match.usedBoards && match.usedBoards[number])) {
          rejection = "One of those cartelas is already in use in this match.";
          return;
        }
        const players = Object.keys(match.players || {}).length;
        match.players = match.players || {};
        match.usedBoards = match.usedBoards || {};
        match.players[playerId] = { telegramId: playerId, displayName: name, boardNumbers: numbers, boards, stake: cost, wallet, joinedAt: now, debited: false };
        numbers.forEach(number => { match.usedBoards[number] = playerId; });
        if (players >= 1 && match.status === "waiting") {
          match.status = "countdown";
          match.countdownEndsAt = now + LOBBY_MS;
        }
        return match;
      });
      if (rejection) return res.status(409).json({ success: false, error: rejection });
      if (!result.committed) return res.status(409).json({ success: false, error: "Unable to join this match. Try again." });

      const joinedMatch = result.snapshot.val();
      const matchId = joinedMatch.matchId;
      const paid = await chargePlayer(playerId, matchId, cost, wallet, "join");
      if (!paid) {
        await matchRef.transaction(current => {
          if (!current || current.matchId !== matchId || !current.players || !current.players[playerId]) return;
          delete current.players[playerId];
          numbers.forEach(number => { if (current.usedBoards && current.usedBoards[number] === playerId) delete current.usedBoards[number]; });
          return current;
        });
        return res.status(409).json({ success: false, error: "Payment could not be completed. No cartelas were reserved." });
      }

      const paidMatch = await matchRef.transaction(current => {
        if (!current || current.matchId !== matchId || !current.players || !current.players[playerId]) return;
        current.players[playerId].debited = true;
        const paidCount = Object.values(current.players).filter(player => player.debited === true).length;
        if (paidCount >= 2 && current.status === "waiting") {
          current.status = "countdown";
          current.countdownEndsAt = Date.now() + LOBBY_MS;
        }
        return current;
      });
      if (!paidMatch.committed) {
        return res.status(409).json({ success: false, error: "Payment was recorded, but the match could not be updated. Contact support with match ID " + matchId + "." });
      }
      console.log("Play Bingo join payment confirmed:", matchId, playerId, cost, wallet);
      return res.json({ success: true, match: paidMatch.snapshot.val() });
    } catch (error) {
      console.error("Play Bingo join failed:", error);
      return res.status(500).json({ success: false, error: error.message || "Unable to join Play Bingo." });
    }
  });

  router.post("/api/play-bingo/add-cartelas", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      const numbers = [...new Set((Array.isArray(req.body && req.body.boardNumbers) ? req.body.boardNumbers : []).map(Number))];
      if (!numbers.length || numbers.some(n => !Number.isInteger(n) || n < 1 || n > 200)) return res.status(400).json({ success: false, error: "Choose valid cartelas." });
      const boards = {};
      for (const number of numbers) boards[number] = await getCatalogBoard(number);
      const matchRef = db.ref(MATCH_PATH);
      let rejection = null;
      const result = await matchRef.transaction(match => {
        rejection = null;
        const player = match && match.players && match.players[playerId];
        if (!match || !player || !["waiting", "countdown"].includes(match.status)) { rejection = "Cartelas are locked after the game starts."; return; }
        if (numbers.some(number => match.usedBoards && match.usedBoards[number])) { rejection = "A selected cartela is already in use."; return; }
        const total = (player.boardNumbers || []).length + numbers.length;
        const stake = total * TOTAL_PER_CARTELA;
        const wallet = player.wallet;
        const existingDebit = req.playerAccount && req.playerAccount.playBingoDebits;
        if (!["balance", "bonusBalance"].includes(wallet) || !existingDebit) {
          // The authoritative balance check happens in chargePlayer after the cartelas are reserved.
        }
        player.wallet = wallet;
        player.stake = stake;
        player.boardNumbers = [...player.boardNumbers, ...numbers];
        player.boards = player.boards || {};
        numbers.forEach(number => { player.boards[number] = boards[number]; match.usedBoards[number] = playerId; });
        return match;
      });
      if (rejection) return res.status(409).json({ success: false, error: rejection });
      if (!result.committed) return res.status(409).json({ success: false, error: "Unable to add cartelas." });
      const updatedMatch = result.snapshot.val();
      const extraCost = numbers.length * TOTAL_PER_CARTELA;
      const operationId = "add-" + crypto.randomBytes(8).toString("hex");
      const paid = await chargePlayer(playerId, updatedMatch.matchId, extraCost,
        updatedMatch.players[playerId].wallet, operationId);
      if (!paid) {
        await matchRef.transaction(current => {
          if (!current || current.matchId !== updatedMatch.matchId || !current.players || !current.players[playerId]) return;
          const player = current.players[playerId];
          player.boardNumbers = player.boardNumbers.filter(number => !numbers.includes(number));
          numbers.forEach(number => { delete player.boards[number]; if (current.usedBoards) delete current.usedBoards[number]; });
          player.stake = Number(player.stake || 0) - extraCost;
          return current;
        });
        return res.status(409).json({ success: false, error: "Payment for additional cartelas failed. The cartelas were released." });
      }
      return res.json({ success: true, match: updatedMatch });
    } catch (error) {
      console.error("Play Bingo add cartelas failed:", error);
      return res.status(500).json({ success: false, error: "Unable to add cartelas." });
    }
  });

  router.get("/api/play-bingo/state", requireTelegramAuth, async (req, res) => {
    try {
      const match = (await db.ref(MATCH_PATH).once("value")).val();
      const playerId = String(req.telegramUser.id);
      if (!match || !match.players || !match.players[playerId]) {
        return res.json({ success: true, joined: false, match: match && match.status === "completed" ? match : null });
      }
      return res.json({ success: true, joined: true, match });
    } catch (error) {
      return res.status(500).json({ success: false, error: "Unable to load the Play Bingo match." });
    }
  });

  router.post("/api/play-bingo/claim", requireTelegramAuth, async (req, res) => {
    try {
      const playerId = String(req.telegramUser.id);
      const matchRef = db.ref(MATCH_PATH);
      let claimResult = null;
      const result = await matchRef.transaction(match => {
        claimResult = null;
        const player = match && match.players && match.players[playerId];
        if (!match || match.status !== "inprogress" || !player) return;
        const patterns = [];
        for (let r = 0; r < 5; r++) patterns.push(Array.from({ length: 5 }, (_, c) => [r, c]));
        for (let c = 0; c < 5; c++) patterns.push(Array.from({ length: 5 }, (_, r) => [r, c]));
        patterns.push([[0,0],[1,1],[2,2],[3,3],[4,4]], [[0,4],[1,3],[2,2],[3,1],[4,0]], [[0,0],[0,4],[4,0],[4,4]]);
        const called = new Set(match.calledNumbers || []);
        const marked = req.body && req.body.markedNumbers && typeof req.body.markedNumbers === "object" ? req.body.markedNumbers : {};
        const hasWin = player.boardNumbers.some(number => {
          const board = player.boards[number];
          if (!board || !Array.isArray(board.rows)) return false;
          return patterns.some(pattern => pattern.every(([r,c]) => {
            if (r === 2 && c === 2) return true;
            const value = Number(board.rows[r][c]);
            return called.has(value) && marked[String(number) + ":" + r + ":" + c] === true;
          }));
        });
        if (!hasWin) { claimResult = { valid: false }; return; }
        match.status = "completed";
        match.completedAt = Date.now();
        match.winner = { telegramId: playerId, displayName: player.displayName };
        match.winningPrize = Number(match.prizePool || 0);
        claimResult = { valid: true, matchId: match.matchId, prize: match.winningPrize };
        return match;
      });
      if (!result.committed || !claimResult) return res.status(409).json({ success: false, error: "BINGO could not be confirmed. Keep playing." });
      if (!claimResult.valid) return res.status(400).json({ success: false, error: "No valid winning pattern yet." });
      await creditHouse(db, claimResult.matchId);
      await settleWinner(db, claimResult.matchId, playerId, claimResult.prize);
      return res.json({ success: true, winner: true, prize: claimResult.prize });
    } catch (error) {
      console.error("Play Bingo claim failed:", error);
      return res.status(500).json({ success: false, error: "Unable to validate BINGO." });
    }
  });
  return router;
}

async function creditHouse(db, matchId) {
  const match = (await db.ref(MATCH_PATH).once("value")).val();
  if (!match || match.matchId !== matchId) throw new Error("Play Bingo match not found for house settlement.");
  const amount = Number(match.houseAmount || 0);
  await db.ref("playBingo/house").transaction(house => {
    house = house || {};
    house.settlements = house.settlements || {};
    if (house.settlements[matchId]) return house;
    house.balance = Number(house.balance || 0) + amount;
    house.settlements[matchId] = { amount, status: "paid", paidAt: Date.now() };
    return house;
  });
}

async function settleWinner(db, matchId, winnerId, prize) {
  const settlementRef = db.ref("playBingo/settlements/" + matchId);
  const reservation = await settlementRef.transaction(current => current || { winnerId, prize, status: "pending", createdAt: Date.now() });
  const settlement = reservation.snapshot.val();
  if (settlement.status === "paid") return;
  const credit = await db.ref("players/" + winnerId).transaction(player => {
    if (!player) return;
    player.playBingoPayouts = player.playBingoPayouts || {};
    if (player.playBingoPayouts[matchId]) return player;
    player.balance = Number(player.balance || 0) + Number(prize || 0);
    player.playBingoPayouts[matchId] = { amount: Number(prize || 0), createdAt: Date.now() };
    player.transactions = player.transactions || {};
    player.transactions["play-bingo-" + matchId] = { type: "play_bingo_prize", amount: Number(prize || 0), status: "completed", createdAt: Date.now() };
    return player;
  });
  if (!credit.committed) throw new Error("Winner prize credit failed.");
  await settlementRef.update({ status: "paid", paidAt: Date.now() });
}

module.exports = { createRoutes, creditHouse, HOUSE_PER_CARTELA, PRIZE_PER_CARTELA, LOBBY_MS, DRAW_INTERVAL_MS, MATCH_PATH };
