const { getDatabase } = require("../../config/firebase");
const { getAddisDateKey } = require("../../utils/addisTime");
const { advanceKnockout } = require("../tournament/knockoutService");
const { settleTournamentPrizes } = require("../tournament/prizeSettlementService");
const { ensureGroupMatch } = require("./matchService");
const {
  openBoardSelection,
  startMatchAfterSelection
} = require("./boardSelectionService");

let timer = null;
let running = false;

async function processScheduledMatches(tournamentDate = getAddisDateKey()) {
  const tournamentSnapshot = await getDatabase()
    .ref("tournaments/" + tournamentDate)
    .get();

  if (!tournamentSnapshot.exists()) return { processed: 0 };

  const tournament = tournamentSnapshot.val();
  if (!tournament.assignmentsCreatedAt || !tournament.groups) {
    return { processed: 0 };
  }

  let processed = 0;
  const groups = Object.values(tournament.groups);

  for (const group of groups) {
    if (!group || !group.groupId || group.scheduledAt === null ||
        group.scheduledAt === undefined || !Number.isFinite(Number(group.scheduledAt))) continue;

    const { matchId, match } = await ensureGroupMatch(tournamentDate, group);
    const now = Date.now();

    if (match.status === "scheduled" && now >= Number(match.scheduledAt)) {
      await openBoardSelection(tournamentDate, matchId);
      processed += 1;
      continue;
    }

    if (match.status === "board_selection" &&
        now >= Number(match.boardSelectionEndsAt || 0)) {
      await startMatchAfterSelection(tournamentDate, matchId);
      processed += 1;
    }
  }

  const allMatchesSnapshot = await getDatabase()
    .ref("tournaments/" + tournamentDate + "/matches")
    .get();
  const allMatches = allMatchesSnapshot.val() || {};

  for (const [matchId, match] of Object.entries(allMatches)) {
    if (!match || match.stage === "preliminary" ||
        !Number.isFinite(Number(match.scheduledAt))) continue;

    const now = Date.now();
    if (match.status === "scheduled" && now >= Number(match.scheduledAt)) {
      await openBoardSelection(tournamentDate, matchId);
      processed += 1;
    } else if (match.status === "board_selection" &&
               now >= Number(match.boardSelectionEndsAt || 0)) {
      await startMatchAfterSelection(tournamentDate, matchId);
      processed += 1;
    }
  }

  const knockout = await advanceKnockout(tournamentDate);
  let prizeSettlement = null;
  if (knockout && knockout.status === "tournament_completed") {
    prizeSettlement = await settleTournamentPrizes(tournamentDate);
  }
  return { processed, groupCount: groups.length, knockout, prizeSettlement };
}

async function runMatchScheduler() {
  if (running) return;
  running = true;
  try {
    await processScheduledMatches();
  } catch (error) {
    console.error("Match scheduler cycle failed:", error);
  } finally {
    running = false;
  }
}

function startMatchScheduler(intervalMs = 5000) {
  if (timer) return;
  runMatchScheduler();
  timer = setInterval(runMatchScheduler, intervalMs);
  console.log("Bingo Champions match scheduler started.");
}

function stopMatchScheduler() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

module.exports = {
  processScheduledMatches,
  startMatchScheduler,
  stopMatchScheduler
};
