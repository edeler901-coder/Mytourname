const crypto = require("crypto");
function normalizeCode(value) { return String(value || "").trim().toUpperCase(); }
function createPlayBingoEngine(db) {
async function advanceRoomIfDue(code) {
  if (normalizeCode(code) !== "SHARED") throw new Error("Play Bingo uses one shared room.");
  const roomRef = db.ref("playBingoRooms/shared");
  const result = await roomRef.transaction(current => {
    const now = Date.now();
    if (!current) return;

    const players = current.players && typeof current.players === "object"
      ? current.players : {};
    const playerCount = Object.values(players).filter(player =>
      player && typeof player === "object"
    ).length;

    // WAITING -> COUNTDOWN: the second player starts the 30-second clock.
    if (current.status === "waiting") {
      if (playerCount < 2) return;
      current.status = "countdown";
      current.countdownStartedAt = now;
      current.countdownEndsAt = now + 30000;
      console.log("Play Bingo: countdown started.", {
        playerCount, gameId: current.gameId || null
      });
      return current;
    }

    // COUNTDOWN -> IN_PROGRESS: never start before a full valid 30 seconds.
    if (current.status === "countdown") {
      if (playerCount < 2) {
        current.status = "waiting";
        current.countdownStartedAt = 0;
        current.countdownEndsAt = 0;
        return current;
      }

      let deadline = Number(current.countdownEndsAt);
      if (Number.isFinite(deadline) && deadline > 0 && deadline < 1000000000000) {
        deadline *= 1000;
        current.countdownEndsAt = deadline;
      }
      if (!Number.isFinite(deadline) || deadline <= 0) {
        const startedAt = Number(current.countdownStartedAt || 0);
        const normalizedStartedAt = startedAt > 0 && startedAt < 1000000000000
          ? startedAt * 1000 : startedAt;
        deadline = normalizedStartedAt > 0 ? normalizedStartedAt + 30000 : now + 30000;
        current.countdownStartedAt = normalizedStartedAt || now;
        current.countdownEndsAt = deadline;
        console.warn("Play Bingo: repaired countdown deadline.", {
          playerCount, gameId: current.gameId || null, deadline
        });
        return current;
      }
      if (now < deadline) return;

      const drawn = Array.isArray(current.drawnNumbers)
        ? current.drawnNumbers.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 75)
        : [];
      const uniqueDrawn = [...new Set(drawn)];
      const remaining = Array.from({ length: 75 }, (_, index) => index + 1)
        .filter(number => !uniqueDrawn.includes(number));

      current.countdownStartedAt = 0;
      current.countdownEndsAt = 0;
      current.startedAt = now;

      if (!remaining.length) {
        current.drawnNumbers = uniqueDrawn;
        current.status = "completed";
        current.claimWindowEndsAt = now + 1500;
        current.resultDisplayUntil = now + 5000;
        return current;
      }

      const firstCall = remaining[Math.floor(Math.random() * remaining.length)];
      current.status = "in_progress";
      current.drawnNumbers = uniqueDrawn.concat(firstCall);
      current.lastCalledNumber = firstCall;
      current.lastCalledAt = now;
      console.log("Play Bingo: game started; first number called.", {
        playerCount, firstCall, gameId: current.gameId || null
      });
      return current;
    }

    // IN_PROGRESS -> next call: exactly one new number per five seconds.
    if (current.status === "in_progress") {
      const drawn = Array.isArray(current.drawnNumbers)
        ? [...new Set(current.drawnNumbers.map(Number).filter(n =>
            Number.isInteger(n) && n >= 1 && n <= 75
          ))]
        : [];

      if (drawn.length >= 75) {
        current.status = "completed";
        current.claimWindowEndsAt = now + 1500;
        current.resultDisplayUntil = now + 5000;
        return current;
      }

      if (drawn.length > 0) {
        const lastCallAt = Number(current.lastCalledAt || current.startedAt || 0);
        if (!lastCallAt || now - lastCallAt < 5000) return;
      }

      const remaining = Array.from({ length: 75 }, (_, index) => index + 1)
        .filter(number => !drawn.includes(number));
      if (!remaining.length) {
        current.status = "completed";
        current.claimWindowEndsAt = now + 1500;
        current.resultDisplayUntil = now + 5000;
        return current;
      }

      const calledNumber = remaining[Math.floor(Math.random() * remaining.length)];
      current.drawnNumbers = drawn.concat(calledNumber);
      current.lastCalledNumber = calledNumber;
      current.lastCalledAt = now;

      if (current.drawnNumbers.length === 75) {
        current.status = "completed";
        current.claimWindowEndsAt = now + 1500;
        current.resultDisplayUntil = now + 5000;
      }
      return current;
    }

    // COMPLETED -> WAITING: show the result, then clear the room for the next game.
    if (current.status === "completed") {
      if (!Number(current.resultDisplayUntil || 0)) {
        current.claimWindowEndsAt = Number(current.claimWindowEndsAt || (now + 1500));
        current.resultDisplayUntil = now + 5000;
        return current;
      }

      if (now < Number(current.resultDisplayUntil)) return current;

      current.lastResult = {
        winners: Array.isArray(current.winners)
          ? current.winners
          : (current.winner ? [current.winner] : []),
        noWinner: !(Array.isArray(current.winners) && current.winners.length) && !current.winner,
        completedAt: now
      };
      current.status = "waiting";
      current.gameId = crypto.randomUUID();
      current.players = {};
      current.drawnNumbers = [];
      current.lastCalledNumber = null;
      current.lastCalledAt = 0;
      current.startedAt = 0;
      current.countdownStartedAt = 0;
      current.countdownEndsAt = 0;
      current.winner = null;
      current.winners = [];
      current.claimWindowEndsAt = 0;
      current.resultDisplayUntil = 0;
      console.log("Play Bingo: room reset for next game.", {
        previousGameId: current.lastResult && current.lastResult.gameId || null
      });
      return current;
    }

    return;
  });

  if (result && result.snapshot) {
    const room = result.snapshot.val();
    if (room && room.status === "countdown") {
      console.log("Play Bingo: countdown engine check.", {
        playerCount: Object.values(room.players || {}).filter(player => player && typeof player === "object").length,
        countdownEndsAt: Number(room.countdownEndsAt || 0),
        now: Date.now(),
        committed: result.committed
      });
    }
    return room;
  }
  const latest = await roomRef.once("value");
  return latest.val();
}
  let engineTimer = null;
  let engineTickRunning = false;
  async function runSharedGameEngine() {
    if (engineTickRunning) return;
    engineTickRunning = true;
    try { await advanceRoomIfDue("SHARED"); }
    catch (error) { console.error("Play Bingo game engine tick failed:", error); }
    finally { engineTickRunning = false; }
  }
  function start() {
    if (engineTimer) return;
    engineTimer = setInterval(runSharedGameEngine, 1000);
    if (engineTimer && typeof engineTimer.unref === "function") engineTimer.unref();
    runSharedGameEngine();
  }
  return { advanceRoomIfDue, runSharedGameEngine, start };
}
module.exports = { createPlayBingoEngine };
