const { db, admin } = require("../config/firebase");

const MATCH_PATH = "playBingoEngine/currentMatch";
const TOTAL_NUMBERS = 75;
const CALL_INTERVAL_MS = 4000;
const RESULT_DISPLAY_MS = 8000;
const POLL_INTERVAL_MS = 250;
let stopping = false;
let diagnosticCycle = 0;
let lastCountdownDiagnosticAt = 0;

async function advanceMatch() {
  const ref = db.ref(MATCH_PATH);
  const result = await ref.transaction(match => {
    if (!match) return;
    const now = Date.now();
    if (match.status === "countdown" && now - lastCountdownDiagnosticAt >= 5000) {
      lastCountdownDiagnosticAt = now;
      console.log("Play Bingo transaction input:", {
        status: match.status,
        countdownEndsAt: match.countdownEndsAt,
        serverNow: now,
        deadlineRemainingMs: Number(match.countdownEndsAt || 0) - now
      });
    }

    if (match.status === "countdown") {
      const deadline = Number(match.countdownEndsAt || 0);
      if (!deadline || deadline > now) return;
      match.status = "playing";
      match.startedAt = now;
      match.nextCallAt = now + CALL_INTERVAL_MS;
      return match;
    }

    if (match.status === "playing") {
      const nextCallAt = Number(match.nextCallAt || 0);
      if (!nextCallAt || nextCallAt > now) return;
      const pool = Array.isArray(match.numberPool) ? match.numberPool : [];
      if (pool.length === 0) {
        match.status = "completed";
        match.completedAt = now;
        match.resetAt = now + RESULT_DISPLAY_MS;
        match.nextCallAt = null;
        return match;
      }
      const number = Number(pool.pop());
      match.numberPool = pool;
      match.calledNumbers = Array.isArray(match.calledNumbers) ? match.calledNumbers : [];
      match.calledNumbers.push(number);
      match.currentCall = number;
      match.lastCalledAt = now;
      match.nextCallAt = now + CALL_INTERVAL_MS;
      if (match.calledNumbers.length >= TOTAL_NUMBERS) {
        match.status = "completed";
        match.completedAt = now;
        match.resetAt = now + RESULT_DISPLAY_MS;
        match.nextCallAt = null;
      }
      return match;
    }

    if (match.status === "completed") {
      const resetAt = Number(match.resetAt || 0);
      if (resetAt && resetAt <= now) return null;
    }
  });

  diagnosticCycle += 1;
  if (diagnosticCycle % 20 === 0) {
    const observed = result.snapshot.val();
    console.log("Play Bingo controller diagnostic:", {
      committed: result.committed,
      status: observed && observed.status,
      countdownEndsAt: observed && observed.countdownEndsAt,
      serverNow: Date.now(),
      deadlineRemainingMs: observed && observed.countdownEndsAt
        ? Number(observed.countdownEndsAt) - Date.now()
        : null
    });
  }

  if (!result.committed) return;
  const match = result.snapshot.val();
  if (!match) {
    console.log("Play Bingo controller: match reset");
  } else if (match.status === "playing" && match.currentCall) {
    console.log("Play Bingo controller: number called", match.currentCall, "match:", match.matchId);
  } else if (match.status === "playing") {
    console.log("Play Bingo controller: countdown completed", match.matchId);
  } else if (match.status === "completed") {
    console.log("Play Bingo controller: match completed", match.matchId);
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function run() {
  console.log("Play Bingo controller started. Poll interval:", POLL_INTERVAL_MS, "ms");
  while (!stopping) {
    try {
      await advanceMatch();
    } catch (error) {
      console.error("Play Bingo controller cycle failed:", error);
    }
    if (!stopping) await sleep(POLL_INTERVAL_MS);
  }
  console.log("Play Bingo controller stopped.");
}

process.once("SIGTERM", () => { stopping = true; });
process.once("SIGINT", () => { stopping = true; });

run().catch(error => {
  console.error("Play Bingo controller fatal error:", error);
  process.exitCode = 1;
}).finally(async () => {
  try {
    if (admin.apps.length) await admin.app().delete();
  } catch (error) {
    console.error("Play Bingo controller Firebase shutdown failed:", error);
  }
});
