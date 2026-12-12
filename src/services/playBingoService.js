const MATCH_PATH = "playBingo/currentMatch";
const DRAW_MS = 4000;
const WORKER_OPERATION_TIMEOUT_MS = 12000;
const WORKER_TICK_MS = 1000;
const WORKER_STATUS_LOG_MS = 10000;

async function processCurrentMatch(db) {
  const ref = db.ref(MATCH_PATH);
  let event = null;

  const result = await ref.transaction(match => {
    event = null;
    if (!match || !match.state) return;

    const now = Date.now();
    if (match.state.status === "countdown" &&
        now >= Number(match.state.countdownEndsAt || 0)) {
      const players = Object.keys(match.participants || {}).length;
      if (players < 2) {
        match.state.status = "waiting";
        match.state.countdownEndsAt = null;
        event = "returned_to_waiting";
        return match;
      }
      const total = Object.values(match.participants || {}).reduce(
        (sum, player) => sum + (player.boardNumbers || []).length, 0
      );
      match.state.status = "inprogress";
      match.state.startedAt = now;
      match.state.lastCallAt = now;
      match.state.totalCartelas = total;
      match.state.prizePool = 0;
      match.state.houseAmount = 0;
      match.state.currentCall = null;
      match.state.calledNumbers = [];
      match.calledNumbers = [];
      event = "started";
      return match;
    }

    if (match.state.status !== "inprogress") return;
    if (now - Number(match.state.lastCallAt || 0) < DRAW_MS) return;

    const called = match.calledNumbers || [];
    const remaining = Array.from({ length: 75 }, (_, index) => index + 1)
      .filter(number => !called.includes(number));

    if (!remaining.length) {
      match.state.status = "completed";
      match.state.completedAt = now;
      match.state.winner = null;
      match.state.winningPrize = 0;
      event = "no_numbers_left";
      return match;
    }

    const next = remaining[Math.floor(Math.random() * remaining.length)];
    match.calledNumbers = [...called, next];
    match.state.calledNumbers = match.calledNumbers;
    match.state.currentCall = next;
    match.state.lastCallAt = now;
    event = "number_called";
    return match;
  });

  const saved = result.snapshot.val();
  if (result.committed && saved?.info?.matchId &&
      (event === "no_numbers_left" || saved.state?.status === "completed")) {
    await db.ref("playBingo/history/" + saved.info.matchId).set({
      matchId: saved.info.matchId,
      status: "completed",
      winner: saved.state.winner || null,
      winningPrize: 0,
      prizePool: 0,
      houseAmount: 0,
      completedAt: saved.state.completedAt,
      playerCount: Object.keys(saved.participants || {}).length
    });
  }

  if (event) {
    console.info("[PB_SINGLE_MATCH]", JSON.stringify({
      matchId: saved?.info?.matchId || null,
      event,
      playerCount: Object.keys(saved?.participants || {}).length,
      calledCount: (saved?.calledNumbers || []).length,
      status: saved?.state?.status || null
    }));
  } else if (saved?.info?.matchId &&
      ["countdown", "inprogress"].includes(saved.state?.status)) {
    console.info("[PB_SINGLE_MATCH_CHECK]", JSON.stringify({
      matchId: saved.info.matchId,
      status: saved.state.status,
      countdownEndsAt: saved.state.countdownEndsAt || null,
      lastCallAt: saved.state.lastCallAt || null,
      serverNow: Date.now(),
      calledCount: (saved.calledNumbers || []).length,
      committed: result.committed
    }));
  }
}

async function runWithTimeout(operation, timeoutMs) {
  let timeout;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error("Play Bingo Firebase operation timed out after " + timeoutMs + "ms"));
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function startPendingMatch(db) {
  await processCurrentMatch(db);
}

function startPlayBingoWorker(db) {
  let busy = false;
  let lastStatusLogAt = 0;

  const tick = async () => {
    if (busy) return;
    busy = true;
    const startedAt = Date.now();
    try {
      await runWithTimeout(
        () => processCurrentMatch(db),
        WORKER_OPERATION_TIMEOUT_MS
      );
    } catch (error) {
      console.error("[PB_SINGLE_MATCH_WORKER_ERROR]", JSON.stringify({
        message: error.message,
        durationMs: Date.now() - startedAt,
        retrying: true
      }));
    } finally {
      busy = false;
    }

    if (Date.now() - lastStatusLogAt >= WORKER_STATUS_LOG_MS) {
      lastStatusLogAt = Date.now();
      console.info("[PB_SINGLE_MATCH_WORKER_HEARTBEAT]", JSON.stringify({
        busy,
        tickMs: WORKER_TICK_MS
      }));
    }
  };

  setInterval(tick, WORKER_TICK_MS);
  console.log("Play Bingo single-match worker started.");
}

module.exports = { startPlayBingoWorker, startPendingMatch, processCurrentMatch };
