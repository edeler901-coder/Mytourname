const { getDatabase } = require("../../config/firebase");
const { getAddisDateKey } = require("../../utils/addisTime");
const { drawNextNumber } = require("./bingoEngine");

let timer = null;
let running = false;

async function processActiveGames(tournamentDate = getAddisDateKey()) {
  const snapshot = await getDatabase()
    .ref("tournaments/" + tournamentDate + "/matches")
    .get();
  const matches = snapshot.val() || {};
  const results = [];

  for (const [matchId, match] of Object.entries(matches)) {
    if (!match || match.status !== "in_progress") continue;
    const result = await drawNextNumber(tournamentDate, matchId);
    if (result.outcome !== "not_due") {
      results.push({ matchId, outcome: result.outcome });
    }
  }

  return { processed: results.length, results };
}

async function runGameEngine() {
  if (running) return;
  running = true;
  try {
    await processActiveGames();
  } catch (error) {
    console.error("Bingo game engine cycle failed:", error);
  } finally {
    running = false;
  }
}

function startGameEngineScheduler(intervalMs = 1000) {
  if (timer) return;
  runGameEngine();
  timer = setInterval(runGameEngine, intervalMs);
  console.log("Bingo game engine scheduler started.");
}

function stopGameEngineScheduler() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

module.exports = {
  processActiveGames,
  startGameEngineScheduler,
  stopGameEngineScheduler
};
