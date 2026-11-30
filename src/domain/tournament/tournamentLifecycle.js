const { getDatabase } = require("../../config/firebase");
const { getAddisDateKey } = require("../../utils/addisTime");
const { ensureTournament, getNextTournamentDate } = require("./tournamentService");
const { closeExpiredRegistration } = require("./registrationCloseService");
const { createPreliminaryAssignments } = require("./assignmentService");

let timer = null;
let running = false;

async function runTournamentLifecycle() {
  if (running) return;
  running = true;

  try {
    const nextDate = getNextTournamentDate();
    await ensureTournament(nextDate);

    const currentDate = getAddisDateKey();
    const currentRef = getDatabase().ref("tournaments/" + currentDate);
    const currentSnapshot = await currentRef.get();

    if (currentSnapshot.exists()) {
      const closed = await closeExpiredRegistration(currentDate);

      if (closed.success) {
        const assignment = await createPreliminaryAssignments(currentDate);
        if (!assignment.success && assignment.reason !== "not_enough_players") {
          console.error("Preliminary assignment not completed:", assignment.message);
        }
      }
    }
  } catch (error) {
    console.error("Tournament lifecycle cycle failed:", error);
  } finally {
    running = false;
  }
}

function startTournamentLifecycle(intervalMs = 60000) {
  if (timer) return;
  runTournamentLifecycle();
  timer = setInterval(runTournamentLifecycle, intervalMs);
  console.log("Bingo Champions tournament lifecycle started.");
}

function stopTournamentLifecycle() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

module.exports = {
  runTournamentLifecycle,
  startTournamentLifecycle,
  stopTournamentLifecycle
};
