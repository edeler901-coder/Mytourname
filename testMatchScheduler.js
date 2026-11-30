const crypto = require("crypto");
const { db } = require("./firebase");
const {
  DRAW_INTERVAL_MS,
  createMatch,
  openBoardSelection,
  startMatch,
  callNextNumber,
  getMatchState,
  getBoardSelectionState,
  selectBoard,
  verifyBingo,
  claimWinner
} = require("./gameEngine");

const CHECK_INTERVAL_MS = 1000;
let started = false;
let running = false;

function testRef(testId) {
  if (!/^TEST_[A-Za-z0-9_-]{8,100}$/.test(String(testId))) {
    throw new Error("Invalid test match ID.");
  }
  return db.ref("testMatches/" + testId);
}

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

async function createIsolatedTestMatch() {
  const { SIMULATORS } = require("./simulatorList");
  const snapshot = await db.ref("simulators").once("value");
  const accounts = snapshot.val() || {};

  const eligible = SIMULATORS.filter(item => {
    const account = accounts[item.id];
    return account &&
      account.isSimulator === true &&
      account.accountType === "simulator";
  });

  if (eligible.length < 4) {
    throw new Error("At least four valid simulator accounts are required.");
  }

  const selected = shuffle(eligible).slice(0, 4);
  const testId = "TEST_" + Date.now().toString(36) + "_" +
    crypto.randomBytes(4).toString("hex");
  const players = selected.map(item => {
    const account = accounts[item.id];
    return {
      telegramId: item.id,
      username: account.username || item.username,
      displayName: account.displayName || item.displayName,
      isSimulator: true,
      accountType: "simulator"
    };
  });

  const group = {
    matchId: testId,
    groupNumber: "TEST",
    roundLabel: "ISOLATED TEST MATCH",
    scheduledAt: new Date().toISOString(),
    players
  };

  const rootRef = testRef(testId);
  await rootRef.set({
    testOnly: true,
    testId,
    matchId: testId,
    status: "active",
    createdAt: Date.now(),
    playerCount: players.length,
    players
  });

  try {
    await createMatch(testId, group);
  } catch (error) {
    await rootRef.update({ status: "creation_failed", error: error.message });
    throw error;
  }

  return {
    testId,
    matchId: testId,
    status: "scheduled",
    playerCount: players.length,
    players: players.map(player => ({
      displayName: player.displayName,
      isSimulator: true
    }))
  };
}

async function processOneTest(testId, metadata) {
  const matchId = metadata.matchId;
  let state = await getMatchState(testId, matchId);
  if (!state) return;

  if (state.status === "scheduled") {
    await openBoardSelection(testId, matchId);
    state = await getMatchState(testId, matchId);
  }

  if (state && state.status === "board_selection") {
    const players = state.players || [];
    for (const player of players) {
      const playerId = String(player.telegramId);
      const selection = await getBoardSelectionState(testId, matchId, playerId);
      if (selection.selectedBoardNumber) continue;

      const available = selection.availableBoards.filter(board => board.available);
      if (!available.length) continue;
      const chosen = available[crypto.randomInt(available.length)];
      await selectBoard(testId, matchId, playerId, chosen.boardNumber);
    }

    if (Date.now() >= Number(state.selectionEndsAt)) {
      await startMatch(testId, matchId);
      state = await getMatchState(testId, matchId);
    }
  }

  if (state && state.status === "in_progress") {
    const lastCalledAt = Number(state.lastCalledNumber && state.lastCalledNumber.calledAt || 0);
    if (!lastCalledAt || Date.now() - lastCalledAt >= DRAW_INTERVAL_MS) {
      const called = await callNextNumber(testId, matchId);
      if (called) {
        for (const player of (state.players || []).filter(item => item.isSimulator === true)) {
          const result = await verifyBingo(testId, matchId, player.telegramId);
          if (result.valid) {
            await claimWinner(testId, matchId, player.telegramId);
            break;
          }
        }
      }
    }

    state = await getMatchState(testId, matchId);
  }

  if (state && state.status === "completed") {
    await testRef(testId).update({
      status: "completed",
      completedAt: Date.now(),
      winner: state.winner || null
    });
  } else if (state && state.status === "in_progress" &&
      Number(state.remainingNumbers) === 0) {
    await testRef(testId).update({
      status: "completed_no_winner",
      completedAt: Date.now()
    });
  }
}

async function processTestMatches() {
  if (running) return;
  running = true;
  try {
    const snapshot = await db.ref("testMatches").once("value");
    const tests = snapshot.val() || {};
    for (const [testId, metadata] of Object.entries(tests)) {
      if (!metadata || metadata.testOnly !== true || metadata.status !== "active") continue;
      try {
        await processOneTest(testId, metadata);
      } catch (error) {
        console.error("Isolated test match error:", testId, error.message);
        await testRef(testId).update({
          lastError: error.message,
          lastErrorAt: Date.now()
        });
      }
    }
  } catch (error) {
    console.error("Test match scheduler error:", error.message);
  } finally {
    running = false;
  }
}

function startTestMatchScheduler() {
  if (started) return;
  started = true;
  console.log("Isolated simulator test-match scheduler started.");

  // One test match is created automatically on the separate test deployment.
  // Existing test records are reused; no Telegram bot or manual command is needed.
  (async () => {
    const snapshot = await db.ref("testMatches").once("value");
    const tests = snapshot.val() || {};
    const hasTestMatch = Object.values(tests).some(
      item => item && item.testOnly === true
    );

    if (!hasTestMatch) {
      const match = await createIsolatedTestMatch();
      console.log("Automatic isolated test match created:", match.testId);
    }
    await processTestMatches();
  })().catch(error => {
    console.error("Automatic isolated test match setup failed:", error.message);
  });

  setInterval(processTestMatches, CHECK_INTERVAL_MS);
}

module.exports = {
  createIsolatedTestMatch,
  startTestMatchScheduler
};
