const crypto = require("crypto");
const { MATCH_PATH, HOUSE_PER_CARTELA, PRIZE_PER_CARTELA, creditHouse } = require("../routes/playBingoRoutes");

async function debitPlayer(db, matchId, playerId, player) {
  const cost = Number(player.stake || 0);
  const wallet = player.wallet;
  const result = await db.ref("players/" + playerId).transaction(account => {
    if (!account) return;
    account.playBingoDebits = account.playBingoDebits || {};
    if (account.playBingoDebits[matchId]) return account;
    if (account.playBingoRefunds) delete account.playBingoRefunds[matchId];
    const balance = Number(account[wallet] || 0);
    if (balance < cost) return;
    account[wallet] = balance - cost;
    account.playBingoDebits[matchId] = { amount: cost, wallet, createdAt: Date.now() };
    account.transactions = account.transactions || {};
    account.transactions["play-bingo-stake-" + matchId] = { type: "play_bingo_stake", amount: cost, status: "completed", createdAt: Date.now() };
    return account;
  });
  return result.committed && !!(result.snapshot.val() || {}).playBingoDebits?.[matchId];
}

async function refundPlayer(db, matchId, playerId) {
  await db.ref("players/" + playerId).transaction(account => {
    if (!account || !account.playBingoDebits || !account.playBingoDebits[matchId]) return account;
    account.playBingoRefunds = account.playBingoRefunds || {};
    if (account.playBingoRefunds[matchId]) return account;
    const debit = account.playBingoDebits[matchId];
    account[debit.wallet] = Number(account[debit.wallet] || 0) + Number(debit.amount || 0);
    account.playBingoRefunds[matchId] = { amount: Number(debit.amount || 0), wallet: debit.wallet, refundedAt: Date.now() };
    delete account.playBingoDebits[matchId];
    if (account.transactions) delete account.transactions["play-bingo-stake-" + matchId];
    return account;
  });
}

const WORKER_LOCK_PATH = "playBingo/workerLock";
const WORKER_LOCK_MS = 120000;

async function acquireWorkerLock(db, owner) {
  const lockRef = db.ref(WORKER_LOCK_PATH);
  const now = Date.now();
  const result = await lockRef.transaction(current => {
    if (current && Number(current.expiresAt || 0) > now && current.owner !== owner) return;
    return { owner, expiresAt: now + WORKER_LOCK_MS };
  });
  return result.committed && result.snapshot.val() && result.snapshot.val().owner === owner;
}

async function releaseWorkerLock(db, owner) {
  await db.ref(WORKER_LOCK_PATH).transaction(current => {
    if (!current || current.owner !== owner) return;
    return null;
  });
}

async function startPendingMatch(db, owner = "play-bingo-" + crypto.randomBytes(16).toString("hex")) {
  if (!(await acquireWorkerLock(db, owner))) return;
  try {
    await processPendingMatch(db);
  } finally {
    await releaseWorkerLock(db, owner);
  }
}

async function processPendingMatch(db) {
  const ref = db.ref(MATCH_PATH);
  const snapshot = await ref.once("value");
  const match = snapshot.val();
  if (!match) return;
  if (match.status === "resetting") {
    await finishAbortedMatchReset(db, match);
    return;
  }
  if (match.status !== "countdown" || Date.now() < Number(match.countdownEndsAt || 0)) return;
  const players = Object.entries(match.players || {});
  for (const [id, player] of players) {
    if (!player.debited && !(await debitPlayer(db, match.matchId, id, player))) {
      await ref.child("players/" + id).update({ paymentFailed: true });
      await ref.transaction(current => {
        if (!current || current.matchId !== match.matchId || current.status !== "countdown") return;
        delete current.players[id];
        Object.keys(current.usedBoards || {}).forEach(number => { if (current.usedBoards[number] === id) delete current.usedBoards[number]; });
        return current;
      });
      continue;
    }
    await ref.child("players/" + id).update({ debited: true });
  }
  const latest = (await ref.once("value")).val();
  if (!latest || latest.matchId !== match.matchId || latest.status !== "countdown") return;
  const activePlayers = Object.values(latest.players || {}).filter(p => p.debited);
  if (activePlayers.length < 2) {
    const resetStarted = await ref.transaction(current => {
      if (!current || current.matchId !== match.matchId || current.status !== "countdown") return;
      current.status = "resetting";
      return current;
    });
    if (resetStarted.committed && resetStarted.snapshot.val()) {
      await finishAbortedMatchReset(db, resetStarted.snapshot.val());
    }
    return;
  }
  const totalCartelas = activePlayers.reduce((sum, p) => sum + p.boardNumbers.length, 0);
  await ref.transaction(current => {
    if (!current || current.matchId !== match.matchId || current.status !== "countdown") return;
    current.status = "inprogress";
    current.startedAt = Date.now();
    current.lastCallAt = Date.now();
    current.prizePool = totalCartelas * PRIZE_PER_CARTELA;
    current.houseAmount = totalCartelas * HOUSE_PER_CARTELA;
    current.totalCartelas = totalCartelas;
    current.calledNumbers = [];
    return current;
  });
}

async function finishAbortedMatchReset(db, match) {
  if (!match || !match.matchId) return;
  for (const [id, player] of Object.entries(match.players || {})) {
    if (player && player.debited) await refundPlayer(db, match.matchId, id);
  }
  const now = Date.now();
  await db.ref(MATCH_PATH).transaction(current => {
    if (!current || current.matchId !== match.matchId || current.status !== "resetting") return;
    return {
      matchId: "PB-" + now + "-" + crypto.randomBytes(3).toString("hex"),
      status: "waiting",
      players: {},
      usedBoards: {},
      calledNumbers: [],
      currentCall: null,
      createdAt: now,
      countdownEndsAt: null,
      startedAt: null,
      completedAt: null,
      prizePool: 0,
      houseAmount: 0
    };
  });
}

async function drawNextNumber(db) {
  const ref = db.ref(MATCH_PATH);
  const before = (await ref.once("value")).val();
  if (!before || before.status !== "inprogress" || Date.now() - Number(before.lastCallAt || 0) < 4000) return;
  const result = await ref.transaction(match => {
    if (!match || match.status !== "inprogress") return;
    const now = Date.now();
    if (now - Number(match.lastCallAt || 0) < 4000) return;
    const remaining = Array.from({ length: 75 }, (_, i) => i + 1).filter(n => !(match.calledNumbers || []).includes(n));
    if (!remaining.length) {
      match.status = "completed";
      match.completedAt = now;
      match.winner = null;
      return match;
    }
    const number = remaining[Math.floor(Math.random() * remaining.length)];
    match.calledNumbers = [...(match.calledNumbers || []), number];
    match.currentCall = number;
    match.lastCallAt = now;
    return match;
  });
  const match = result.snapshot.val();
  if (result.committed && match && match.status === "completed" && match.houseAmount) {
    await recordHouseSettlement(db, match);
  }
}

async function recordHouseSettlement(db, match) {
  return creditHouse(db, match.matchId);
}

function startPlayBingoWorker(db) {
  let busy = false;
  let countdownTimer = null;
  let scheduledMatchId = null;
  let scheduledEndAt = null;

  async function scheduleCountdownStart() {
    const match = (await db.ref(MATCH_PATH).once("value")).val();
    if (!match || match.status !== "countdown" || !Number(match.countdownEndsAt)) {
      if (countdownTimer) clearTimeout(countdownTimer);
      countdownTimer = null;
      scheduledMatchId = null;
      scheduledEndAt = null;
      return;
    }

    const matchId = match.matchId;
    const endAt = Number(match.countdownEndsAt);
    if (countdownTimer && scheduledMatchId === matchId && scheduledEndAt === endAt) return;

    if (countdownTimer) clearTimeout(countdownTimer);
    scheduledMatchId = matchId;
    scheduledEndAt = endAt;
    countdownTimer = setTimeout(async () => {
      countdownTimer = null;
      scheduledMatchId = null;
      scheduledEndAt = null;
      try {
        await startPendingMatch(db);
      } catch (error) {
        console.error("Play Bingo countdown start failed:", error);
      }
    }, Math.max(0, endAt - Date.now()));
  }

  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await scheduleCountdownStart();
      const current = (await db.ref(MATCH_PATH).once("value")).val();
      if (current && current.status === "resetting") await startPendingMatch(db);
      await drawNextNumber(db);
    } catch (error) {
      console.error("Play Bingo worker error:", error);
    } finally {
      busy = false;
    }
  }, 1000);

  console.log("Play Bingo worker started with scheduled countdown start.");
}

module.exports = { startPlayBingoWorker, startPendingMatch, drawNextNumber, debitPlayer, creditHouse };
