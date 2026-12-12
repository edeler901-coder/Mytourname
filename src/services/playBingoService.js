const crypto = require("crypto");
const { creditHouse, GAME_PATH } = require("../routes/playBingoRoutes");

const ROOT = "playBingo";
const LEASE = ROOT + "/worker/lease";
const LEASE_MS = 60000;
const DRAW_MS = 4000;

async function acquire(db, owner) {
  const now = Date.now();
  const result = await db.ref(LEASE).transaction(current => {
    if (current && Number(current.expiresAt || 0) > now && current.owner !== owner) return;
    return {
      owner,
      acquiredAt: current?.owner === owner ? current.acquiredAt : now,
      heartbeatAt: now,
      expiresAt: now + LEASE_MS
    };
  });
  return result.committed && result.snapshot.val()?.owner === owner;
}

async function renew(db, owner) {
  const now = Date.now();
  const result = await db.ref(LEASE).transaction(current => {
    if (!current || current.owner !== owner) return;
    current.heartbeatAt = now;
    current.expiresAt = now + LEASE_MS;
    return current;
  });
  return result.committed && result.snapshot.val()?.owner === owner;
}

async function release(db, owner) {
  await db.ref(LEASE).transaction(current => current?.owner === owner ? null : undefined);
}

async function cleanupLegacyPlayBingoData(db) {
  const obsoletePaths = [
    ROOT + "/lobby",
    ROOT + "/matches",
    ROOT + "/activeMatches",
    ROOT + "/playerMatches"
  ];
  await Promise.all(obsoletePaths.map(path => db.ref(path).remove()));
  console.log("Old Play Bingo lobby, match, active-match, and player-match data removed.");
}

async function processCountdown(db) {
  const ref = db.ref(GAME_PATH);
  const result = await ref.transaction(game => {
    if (!game || game.status !== "countdown") return;
    const players = Object.values(game.players || {});
    if (players.length < 2 || Date.now() < Number(game.countdownEndsAt || 0)) return;
    game.status = "inprogress";
    game.startedAt = Date.now();
    game.lastCallAt = Date.now();
    game.prizePool = 0;
    game.houseAmount = 0;
    game.totalCartelas = players.reduce((total, player) => total + (player.boardNumbers || []).length, 0);
    game.calledNumbers = [];
    game.currentCall = null;
    return game;
  });
  return result.committed;
}

async function drawNextNumber(db) {
  const ref = db.ref(GAME_PATH);
  let completedGame = null;
  const result = await ref.transaction(game => {
    if (!game || game.status !== "inprogress") return;
    const now = Date.now();
    if (now - Number(game.lastCallAt || 0) < DRAW_MS) return;
    const called = game.calledNumbers || [];
    const remaining = Array.from({ length: 75 }, (_, index) => index + 1)
      .filter(number => !called.includes(number));
    if (!remaining.length) {
      game.status = "completed";
      game.completedAt = now;
      game.winner = null;
      game.winningPrize = 0;
      completedGame = game;
      return game;
    }
    const next = remaining[Math.floor(Math.random() * remaining.length)];
    game.calledNumbers = [...called, next];
    game.currentCall = next;
    game.lastCallAt = now;
    return game;
  });
  if (result.committed && completedGame) {
    await creditHouse(db, completedGame.matchId);
    await db.ref(ROOT + "/history/" + completedGame.matchId).set({
      matchId: completedGame.matchId,
      status: "completed",
      winner: null,
      winningPrize: 0,
      prizePool: 0,
      houseAmount: 0,
      completedAt: completedGame.completedAt,
      playerCount: Object.keys(completedGame.players || {}).length
    });
  }
}

async function withWorkerLease(db, owner, work) {
  if (!await acquire(db, owner)) return;
  let renewing = false;
  const heartbeat = setInterval(async () => {
    if (renewing) return;
    renewing = true;
    try {
      if (!await renew(db, owner)) console.error("Play Bingo worker lease ownership was lost:", owner);
    } catch (error) {
      console.error("Play Bingo worker lease renewal failed:", error);
    } finally {
      renewing = false;
    }
  }, 10000);
  try {
    await work();
  } finally {
    clearInterval(heartbeat);
    await release(db, owner);
  }
}

async function startPendingMatch(db, owner = "pb-" + crypto.randomBytes(12).toString("hex")) {
  await withWorkerLease(db, owner, async () => {
    await processCountdown(db);
    await drawNextNumber(db);
  });
}

function startPlayBingoWorker(db) {
  let busy = false;
  const owner = "pb-worker-" + crypto.randomBytes(12).toString("hex");
  (async () => {
    try {
      await cleanupLegacyPlayBingoData(db);
    } catch (error) {
      console.error("Play Bingo legacy-data cleanup failed:", error);
    }
    setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await withWorkerLease(db, owner, async () => {
          await processCountdown(db);
          await drawNextNumber(db);
        });
      } catch (error) {
        console.error("Play Bingo worker error:", error);
      } finally {
        busy = false;
      }
    }, 1000);
    console.log("Play Bingo single-game worker started with renewable lease.");
  })();
}

module.exports = {
  startPlayBingoWorker,
  startPendingMatch,
  processCountdown,
  drawNextNumber,
  cleanupLegacyPlayBingoData
};
