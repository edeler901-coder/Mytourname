
const { db } = require("../config/firebase");
const bot = require("../bots/telegramBot");

const {
  DRAW_INTERVAL_MS,
  createMatch,
  openBoardSelection,
  startMatch,
  callNextNumber,
  getMatchState,
  getBoardSelectionState,
  selectBoard,
  evaluateMatchWinner,
  syncMatchStats
} = require("../services/matchService");

const { processTournamentProgression } = require("../services/bracketProgressionService");

const CHECK_INTERVAL_MS = 1000;

let schedulerStarted = false;
let schedulerRunning = false;

const initializedMatches = new Set();

// Each active match draws on its own timer so other groups cannot delay it.
const activeDrawTimers = new Map();
const activeDrawLocks = new Set();
const simulatorSelectionTimes = new Map();
const sentNotificationFlags = new Set();
const completedStatsSynced = new Set();
const progressionRecoveryDates = new Set();
const statsSyncRetryAt = new Map();
let scheduleCache = { date: null, at: 0, value: null };
const completedSkip = new Set();

async function syncCompletedMatchStats(tournamentDate, matchId) {
  const key = `${tournamentDate}_${matchId}`;
  if (completedStatsSynced.has(key)) return true;

  const retryAt = statsSyncRetryAt.get(key) || 0;
  if (Date.now() < retryAt) return false;

  // Retry incomplete or temporarily failed syncs at most once every 30 seconds.
  // Both in-memory guards reset on restart, so startup recovery remains intact.
  statsSyncRetryAt.set(key, Date.now() + 30000);
  const synced = await syncMatchStats(tournamentDate, matchId);
  if (synced) {
    completedStatsSynced.add(key);
    statsSyncRetryAt.delete(key);
  }
  return synced;
}

function stopIndependentDrawing(key) {
  const timer = activeDrawTimers.get(key);
  if (timer) clearInterval(timer);
  activeDrawTimers.delete(key);
}

async function claimNotificationOnce(tournamentDate, matchId, flag, timestamp) {
  const key = `${tournamentDate}_${matchId}_${flag}`;
  if (sentNotificationFlags.has(key)) return false;

  const noticeRef = db.ref(
    `tournaments/${tournamentDate}/matches/${matchId}/notificationFlags/${flag}`
  );
  const result = await noticeRef.transaction(current => {
    // Abort instead of rewriting an already-set child of the match record.
    if (current) return;
    return timestamp;
  });

  if (result.committed || result.snapshot.exists()) {
    sentNotificationFlags.add(key);
  }
  return result.committed && Number(result.snapshot.val()) === timestamp;
}

async function drawForActiveMatch(tournamentDate, matchId, matchLabel) {
  const key = tournamentDate + "_" + matchId;
  if (activeDrawLocks.has(key)) return;

  activeDrawLocks.add(key);

  try {
    const state = await getMatchState(tournamentDate, matchId);

    if (!state || state.status !== "in_progress") {
      stopIndependentDrawing(key);
      return;
    }

    // Recover matches that already exhausted all 75 numbers before this
    // scheduler instance started. Do not attempt another draw first.
    const drawnCount = Array.isArray(state.drawnNumbers)
      ? state.drawnNumbers.length
      : 0;
    if (drawnCount >= 75 || Number(state.remainingNumbers) <= 0) {
      const winner = await evaluateMatchWinner(tournamentDate, matchId);
      if (winner) {
        console.log(
          `75-number recovery winner confirmed in ${matchLabel}: ${winner.telegramId}`
        );
      } else {
        const refreshed = await getMatchState(tournamentDate, matchId);
        if (refreshed && refreshed.status === "completed") {
          console.log(`75-number recovery completed: ${matchLabel}`);
        } else {
          console.error(
            `75-number recovery did not complete ${matchLabel}:`,
            { drawnCount, remainingNumbers: state.remainingNumbers, playerCount: state.players?.length || 0 }
          );
        }
      }
      return;
    }

    const lastCalledAt = state.lastCalledNumber
      ? Number(state.lastCalledNumber.calledAt)
      : 0;

    if (lastCalledAt > 0 && Date.now() - lastCalledAt < DRAW_INTERVAL_MS) {
      return;
    }

    const result = await callNextNumber(tournamentDate, matchId);

    if (!result) return;

    console.log(
      `${matchLabel}: called ${result.letter}-${result.number}`
    );

    // Evaluate every board as one group to detect same-called-number ties.
    try {
      const winner = await evaluateMatchWinner(tournamentDate, matchId);
      if (winner) {
        console.log(
          `Bingo winner confirmed in ${matchLabel}: ${winner.telegramId}`
        );
      }
    } catch (error) {
      console.error("Bingo evaluation failed:", matchId, error.message);
    }
  } catch (error) {
    console.error(`${matchLabel} drawing error:`, error.message);

    // A match that has exhausted all 75 numbers still needs its final
    // winner evaluation. callNextNumber throws before the normal evaluator
    // runs, so perform the 75-number fallback here.
    if (error.message === "No more numbers available.") {
      try {
        const winner = await evaluateMatchWinner(tournamentDate, matchId);
        if (winner) {
          console.log(
            `75-number fallback winner confirmed in ${matchLabel}: ${winner.telegramId}`
          );
        }
      } catch (evaluationError) {
        console.error(
          "Final Bingo evaluation failed:",
          matchId,
          evaluationError.message
        );
      }
    }
  } finally {
    activeDrawLocks.delete(key);
  }
}

function startIndependentDrawing(tournamentDate, matchId, matchLabel) {
  const key = tournamentDate + "_" + matchId;
  if (activeDrawTimers.has(key)) return;

  // Draw immediately when due, then check independently every 4 seconds.
  // This matches DRAW_INTERVAL_MS and reduces active-match Firebase reads.
  const timer = setInterval(() => {
    drawForActiveMatch(tournamentDate, matchId, matchLabel);
  }, DRAW_INTERVAL_MS);

  activeDrawTimers.set(key, timer);
  drawForActiveMatch(tournamentDate, matchId, matchLabel);
}


function getAddisDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Addis_Ababa",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const values = {};

  for (const part of parts) {
    values[part.type] = part.value;
  }

  return `${values.year}-${values.month}-${values.day}`;
}

async function processScheduledMatches() {
  // Do not poll Firebase before the 4:20 PM Addis Ababa assignment deadline.
  // This still resumes automatically after a restart at or after the deadline.
  const addisTimeParts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Addis_Ababa",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date());
  const addisTime = {};
  for (const part of addisTimeParts) {
    if (part.type !== "literal") addisTime[part.type] = Number(part.value);
  }
  if (
    addisTime.hour < 16 ||
    (addisTime.hour === 16 && addisTime.minute < 20)
  ) {
    return;
  }

  if (schedulerRunning) return;

  schedulerRunning = true;

  try {
    const tournamentDate = getAddisDate();

    let tournament;
    if (scheduleCache.date === tournamentDate && Date.now() - scheduleCache.at < 10000) {
      tournament = scheduleCache.value;
    } else {
      const tournamentSnapshot = await db.ref(`tournaments/${tournamentDate}`).once("value");
      tournament = tournamentSnapshot.exists() ? tournamentSnapshot.val() : null;
      scheduleCache = { date: tournamentDate, at: Date.now(), value: tournament };
    }
    if (!tournament) return;

    // Process every valid assigned tournament regardless of its top-level
    // progress label. Match status and each match schedule control execution;
    // a stale or advanced tournament label must not strand scheduled matches.
    // Explicit cancellation is the only top-level status that blocks matches.
    if (tournament.status === "cancelled") {
      console.log("Game scheduler skipped cancelled tournament:", tournamentDate);
      return;
    }

    if (!tournament.groups || !tournament.assignmentsCreatedAt) {
      console.log("Game scheduler waiting for assignments:", {
        tournamentDate,
        status: tournament.status || "missing",
        hasGroups: Boolean(tournament.groups),
        assignmentsCreatedAt: tournament.assignmentsCreatedAt || null
      });
      return;
    }

    const preliminaryMatches = Object.values(tournament.groups);
    const knockoutMatches = Object.values(tournament.bracket?.rounds || {})
      .flatMap(stage => Object.values(stage.matches || {}));
    const allMatches = [...preliminaryMatches, ...knockoutMatches];

    for (const group of allMatches) {
      if (
        !group ||
        !group.matchId ||
        !Array.isArray(group.players) ||
        group.players.length === 0
      ) {
        continue;
      }

      const matchLabel = group.roundLabel || ("Group " + group.groupNumber);

      try {
        const matchKey = `${tournamentDate}_${group.matchId}`;

        // Initialize or repair each match once per server process.
        // The set resets on restart, so missing records are still repaired.
        // Avoiding a transaction every second reduces unnecessary RTDB work
        // and prevents overlapping Firebase listener operations.
        if (!initializedMatches.has(matchKey)) {
          await createMatch(tournamentDate, group);
          initializedMatches.add(matchKey);
        }

        // Skip finished matches and matches more than 5 minutes from start.
        const earlyTime = new Date(group.scheduledAt).getTime();
        if (completedSkip.has(matchKey) ||
            (Number.isFinite(earlyTime) && earlyTime - Date.now() > 300000)) continue;

        // Read the current status before attempting to open board selection.
        // Completed matches must never receive another board-selection transaction.
        let state = await getMatchState(
          tournamentDate,
          group.matchId
        );

        if (!state) {
          console.error(matchLabel + ": match record missing.");
          continue;
        }

        if (state.status === "completed") {
          if (await syncCompletedMatchStats(tournamentDate, group.matchId)) completedSkip.add(matchKey);
          continue;
        }

        const scheduledTime = new Date(
          group.scheduledAt
        ).getTime();

        if (!Number.isFinite(scheduledTime)) {
          console.error(
            `${matchLabel}: invalid scheduled time.`
          );
          continue;
        }

        const now = Date.now();
        const reminderWindowStart = scheduledTime - 5 * 60 * 1000;

        // Send one reminder five minutes before the scheduled match.
        // The shared notification flag prevents duplicate sends across restarts.
        if (now >= reminderWindowStart && now < scheduledTime) {
          const shouldSendReminder = await claimNotificationOnce(
            tournamentDate, group.matchId, "five_minute_reminder", scheduledTime
          );

          if (shouldSendReminder) {
            const rawRound = String(group.roundLabel || group.stage || "Group Stage");
            const normalizedRound = rawRound.toLowerCase();
            let roundName = rawRound;

            if (normalizedRound.includes("group")) roundName = "የቡድን ዙር";
            else if (normalizedRound.includes("round of 32") || normalizedRound.includes("round32")) roundName = "የ32 ቡድኖች ዙር";
            else if (normalizedRound.includes("round of 16") || normalizedRound.includes("round16")) roundName = "የ16 ቡድኖች ዙር";
            else if (normalizedRound.includes("quarter")) roundName = "ሩብ ፍጻሜ";
            else if (normalizedRound.includes("semi")) roundName = "ግማሽ ፍጻሜ";
            else if (normalizedRound.includes("final")) roundName = "ፍጻሜ";

            const scheduledClock = new Intl.DateTimeFormat("en-GB", {
              timeZone: "Africa/Addis_Ababa",
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23"
            }).format(new Date(scheduledTime));

            const reminderMessage =
              "🏆 የቢንጎ ውድድር ጨዋታዎ ሊጀምር ነው!\n\n" +
              "📅 ዙር፦ " + roundName + "\n" +
              "⏰ ሰዓት፦ " + scheduledClock + " EAT\n\n" +
              "ጨዋታዎ በ5 ደቂቃ ውስጥ ይጀምራል! ለመጫወት አፕሊኬሽኑን ይክፈቱ።\n\n" +
              "መልካም ዕድል! 🍀";

            for (const player of (state.players || group.players || [])) {
              if (player && player.telegramId && player.isSimulator !== true) {
                await bot.notifyPlayer(player.telegramId, reminderMessage);
              }
            }
          }
        }

        if (now < scheduledTime) {
          continue;
        }

        // Only a genuinely scheduled match may open board selection.
        // Board-selection and in-progress matches continue from their existing state.
        let opened = false;
        if (state.status === "scheduled") {
          opened = await openBoardSelection(
            tournamentDate,
            group.matchId
          );

          state = await getMatchState(
            tournamentDate,
            group.matchId
          );

          if (!state) {
            console.error(matchLabel + ": match record missing after open attempt.");
            continue;
          }
          if (state.status === "scheduled") {
            console.error(matchLabel + ": board selection did not open. scheduledAt=" + state.scheduledAt + ", serverTime=" + new Date().toISOString() + ", openCommitted=" + opened);
            continue;
          }
        }

        if (state.status === "board_selection") {
          // Give every simulator its own persistent random selection time,
          // between 25 and 70 seconds after this match's selection window opens.
          const crypto = require("crypto");
          const selectionStart = Number(state.selectionStartedAt);
          const selectionEnd = Number(state.selectionEndsAt);
          for (const player of (state.players || []).filter(item => item && item.isSimulator === true)) {
            try {
              const playerId = String(player.telegramId);
              const scheduledRef = db.ref(
                "tournaments/" + tournamentDate + "/matches/" +
                group.matchId + "/simulatorBoardSelectionAt/" + playerId
              );
              const selectionTimeKey = `${matchKey}_${playerId}`;
              let selectAt = simulatorSelectionTimes.get(selectionTimeKey);
              if (!Number.isFinite(selectAt)) {
                const scheduledTransaction = await scheduledRef.transaction(current => {
                  if (current) return current;
                  if (!Number.isFinite(selectionStart) || !Number.isFinite(selectionEnd)) return;
                  const randomTime = selectionStart + crypto.randomInt(25000, 70001);
                  if (randomTime >= selectionEnd) return;
                  return randomTime;
                });
                selectAt = Number(scheduledTransaction.snapshot.val());
                if (Number.isFinite(selectAt)) {
                  simulatorSelectionTimes.set(selectionTimeKey, selectAt);
                }
              }
              if (!Number.isFinite(selectAt) || Date.now() < selectAt) continue;

              const selection = await getBoardSelectionState(
                tournamentDate,
                group.matchId,
                playerId
              );
              if (!selection.selectedBoardNumber) {
                const available = selection.availableBoards.filter(board => board.available);
                if (available.length) {
                  const board = available[crypto.randomInt(available.length)];
                  await selectBoard(tournamentDate, group.matchId, playerId, board.boardNumber);
                }
              }
            } catch (error) {
              console.error("Simulator board selection failed:", player.telegramId, error.message);
            }
          }

        }

        // Start only after board selection has closed.
        if (state.status === "board_selection") {
          if (
            Date.now() >= Number(state.selectionEndsAt)
          ) {
            await startMatch(
              tournamentDate,
              group.matchId
            );

            state = await getMatchState(
              tournamentDate,
              group.matchId
            );
          }
        }

        // Retry completed-match statistics safely after any process restart.
        if (state && state.status === "completed") {
          if (await syncCompletedMatchStats(tournamentDate, group.matchId)) completedSkip.add(matchKey);
          continue;
        }

        // Drawing runs independently for each active match.
        startIndependentDrawing(
          tournamentDate,
          group.matchId,
          matchLabel
        );

      } catch (error) {
        console.error(
          `${matchLabel} scheduler error:`,
          error.message
        );
      }
    }

    // One-time recovery for stages whose final match completed before
    // this server process started. New completions trigger progression directly.
    if (!progressionRecoveryDates.has(tournamentDate)) {
      progressionRecoveryDates.add(tournamentDate);
      await processTournamentProgression(tournamentDate);
    }

  } catch (error) {
    console.error("Game scheduler error:", error);
  } finally {
    schedulerRunning = false;
  }
}

function startGameScheduler() {
  if (schedulerStarted) return;

  schedulerStarted = true;

  console.log("Automatic game scheduler started.");

  processScheduledMatches();

  setInterval(
    processScheduledMatches,
    CHECK_INTERVAL_MS
  );
}

module.exports = {
  startGameScheduler,
  processScheduledMatches
};
