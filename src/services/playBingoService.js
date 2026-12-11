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

async function startPendingMatch(db) {
  const ref = db.ref(MATCH_PATH);
  const snapshot = await ref.once("value");
  const match = snapshot.val();
  if (!match || match.status !== "countdown" || Date.now() < Number(match.countdownEndsAt || 0)) return;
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
    for (const [id, player] of Object.entries(latest.players || {})) {
      if (player.debited) {
        await refundPlayer(db, match.matchId, id);
        await ref.child("players/" + id).update({ debited: false });
      }
    }
    await ref.update({ status: "waiting", countdownEndsAt: null });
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
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await startPendingMatch(db);
      await drawNextNumber(db);
    } catch (error) {
      console.error("Play Bingo worker error:", error);
    } finally {
      busy = false;
    }
  }, 1000);
  console.log("Play Bingo worker started.");
}

module.exports = { startPlayBingoWorker, startPendingMatch, drawNextNumber, debitPlayer, creditHouse };
