const crypto = require("crypto");
const { db } = require("../config/firebase");
const { settleTournament } = require("./tournamentSettlementService");
const { getFixedRoundStart } = require("./tournamentConfig");
const { createMatch } = require("./matchService");

const GAME_SLOT_INTERVAL_MS = 5 * 60 * 1000;
const GAMES_PER_SLOT = 1;

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// A bracket stage is not ready for players until every actual match record
// exists in /matches. Keep this idempotent and retry after partial failures.
const readyStages = new Set();

async function ensureStageMatchesAndAssignments(tournamentDate, stage) {
  if (!stage || !stage.key || !stage.matches) {
    throw new Error("Bracket stage is missing its key or matches.");
  }

  const stageCacheKey = tournamentDate + "_" + stage.key;
  if (readyStages.has(stageCacheKey)) return;

  const entries = Object.values(stage.matches);
  if (!entries.length) {
    throw new Error("Bracket stage has no matches: " + stage.key);
  }

  // createMatch verifies the saved RTDB record and leaves active/completed
  // matches untouched. Do not publish player assignments until all succeed.
  for (const entry of entries) {
    const savedMatch = await createMatch(tournamentDate, entry);
    if (!savedMatch || savedMatch.matchId !== entry.matchId) {
      throw new Error("Match record could not be verified: " + entry.matchId);
    }
  }

  const assignmentUpdates = {};
  for (const match of entries) {
    for (const player of match.players || []) {
      assignmentUpdates["playerAssignments/" + String(player.telegramId)] = {
        tournamentId: tournamentDate,
        matchId: match.matchId,
        roundKey: stage.key,
        roundLabel: match.roundLabel || stage.label,
        matchNumber: match.matchNumber,
        scheduledAt: match.scheduledAt,
        status: "assigned"
      };
    }
  }

  if (Object.keys(assignmentUpdates).length) {
    await db.ref("tournaments/" + tournamentDate).update(assignmentUpdates);
  }

  readyStages.add(stageCacheKey);
  console.log(
    "Bracket stage ready: " + stage.label +
    " — " + entries.length +
    " match records verified before player assignments."
  );
}

async function readCompletedWinners(tournamentDate, matchEntries) {
  const winners = [];
  let latestCompletion = 0;

  for (const entry of matchEntries) {
    const snapshot = await db.ref(
      "tournaments/" + tournamentDate + "/matches/" + entry.matchId
    ).once("value");
    const match = snapshot.val();

    if (!match || match.status !== "completed" || !match.winner) {
      return null;
    }

    const winnerId = String(match.winner.telegramId);
    const player = (entry.players || []).find(
      item => String(item.telegramId) === winnerId
    );

    if (!player) {
      throw new Error("Winner is not a participant in match " + entry.matchId);
    }

    winners.push(player);
    latestCompletion = Math.max(
      latestCompletion,
      Number(match.completedAt || match.winner.claimedAt || 0)
    );
  }

  return { winners, latestCompletion };
}

async function saveNextStage(tournamentDate, roundKey, roundLabel, players, firstGameAt) {
  if (!Array.isArray(players) || players.length < 2 || players.length % 2 !== 0) {
    throw new Error("Invalid qualifier count for " + roundLabel + ".");
  }

  const tournamentRef = db.ref("tournaments/" + tournamentDate);
  const stageRef = tournamentRef.child("bracket/rounds/" + roundKey);
  const shuffled = shuffle(players);
  const matches = {};

  for (let i = 0; i < shuffled.length; i += 2) {
    const matchId = crypto.randomUUID();
    const matchNumber = i / 2 + 1;
    const slotNumber = Math.floor((matchNumber - 1) / GAMES_PER_SLOT);
    const scheduledAt = firstGameAt + slotNumber * GAME_SLOT_INTERVAL_MS;

    matches[matchId] = {
      matchId,
      roundKey,
      roundLabel,
      matchNumber,
      slotNumber: slotNumber + 1,
      players: [shuffled[i], shuffled[i + 1]],
      scheduledAt: new Date(scheduledAt).toISOString(),
      status: "scheduled"
    };
  }

  const result = await stageRef.transaction(current => {
    if (current) return current;
    return {
      key: roundKey,
      label: roundLabel,
      status: "scheduled",
      createdAt: Date.now(),
      scheduledAt: new Date(firstGameAt).toISOString(),
      matches
    };
  });

  const stage = result.snapshot.val();
  if (!stage || !stage.matches) {
    throw new Error("Unable to save " + roundLabel + ".");
  }

  await ensureStageMatchesAndAssignments(tournamentDate, stage);

  console.log(
    roundLabel + " created for " + tournamentDate + ": " +
    Object.keys(stage.matches).length + " matches, " +
    GAMES_PER_SLOT + " game(s) per 5-minute slot."
  );

  return stage;
}

async function stageIsComplete(tournamentDate, stage) {
  if (!stage || !stage.matches) return false;
  const entries = Object.values(stage.matches);
  if (!entries.length) return false;
  return Boolean(await readCompletedWinners(tournamentDate, entries));
}

async function processTournamentProgression(tournamentDate) {
  const tournamentRef = db.ref("tournaments/" + tournamentDate);
  const tournamentSnapshot = await tournamentRef.once("value");
  const tournament = tournamentSnapshot.val();

  if (!tournament) return;
  // A completed tournament keeps retrying any interrupted, idempotent payout.
  if (tournament.status === "completed") {
    await settleTournament(tournamentDate);
    return;
  }
  if (tournament.status !== "assigned" ||
      !tournament.assignmentsCreatedAt || !tournament.groups) return;

  let bracket = tournament.bracket || {};
  let rounds = bracket.rounds || {};

  // Also recover any stage persisted before a previous process stopped
  // between writing bracket metadata and creating its real match records.
  for (const stage of Object.values(rounds)) {
    await ensureStageMatchesAndAssignments(tournamentDate, stage);
  }

  // 32 preliminary group winners qualify for the Round of 32.
  if (!rounds.round32) {
    const groups = Object.values(tournament.groups);
    if (groups.length !== 32) return;

    const groupResults = await readCompletedWinners(tournamentDate, groups);
    if (!groupResults || groupResults.winners.length !== 32) return;

    await saveNextStage(
      tournamentDate,
      "round32",
      "ROUND OF 32",
      groupResults.winners,
      getFixedRoundStart(tournamentDate, "round32")
    );
    return;
  }

  const progression = [
    { previous: "round32", next: "round16", label: "ROUND OF 16" },
    { previous: "round16", next: "quarterfinals", label: "QUARTER-FINALS" },
    { previous: "quarterfinals", next: "semifinals", label: "SEMI-FINALS" }
  ];

  for (const step of progression) {
    bracket = (await tournamentRef.child("bracket").once("value")).val() || {};
    rounds = bracket.rounds || {};

    if (rounds[step.next]) continue;
    const previousStage = rounds[step.previous];
    if (!previousStage) return;

    const result = await readCompletedWinners(
      tournamentDate,
      Object.values(previousStage.matches || {})
    );
    if (!result) return;

    await saveNextStage(
      tournamentDate,
      step.next,
      step.label,
      result.winners,
      getFixedRoundStart(tournamentDate, step.next)
    );
    return;
  }

  // The third-place playoff runs first. The Grand Final is scheduled only
  // after that match is complete, so the final result can trigger settlement
  // and every prize (including the fourth-place refund) immediately.
  bracket = (await tournamentRef.child("bracket").once("value")).val() || {};
  rounds = bracket.rounds || {};
  const semifinals = rounds.semifinals;

  if (semifinals) {
    const semiEntries = Object.values(semifinals.matches || {});
    const semiResults = [];
    let latestSemiCompletion = 0;

    for (const entry of semiEntries) {
      const snapshot = await db.ref(
        "tournaments/" + tournamentDate + "/matches/" + entry.matchId
      ).once("value");
      const match = snapshot.val();
      if (!match || match.status !== "completed" || !match.winner) return;

      const winnerId = String(match.winner.telegramId);
      const winner = (entry.players || []).find(
        player => String(player.telegramId) === winnerId
      );
      const loser = (entry.players || []).find(
        player => String(player.telegramId) !== winnerId
      );
      if (!winner || !loser) {
        throw new Error("Semi-final result has invalid participants.");
      }
      semiResults.push({ winner, loser });
      latestSemiCompletion = Math.max(
        latestSemiCompletion,
        Number(match.completedAt || match.winner.claimedAt || 0)
      );
    }

    if (semiResults.length !== 2) return;
    const finalists = semiResults.map(result => result.winner);
    const thirdPlacePlayers = semiResults.map(result => result.loser);

    if (!rounds.thirdPlace) {
      await saveNextStage(
        tournamentDate, "thirdPlace", "THIRD PLACE MATCH",
        thirdPlacePlayers, getFixedRoundStart(tournamentDate, "thirdPlace")
      );
      await tournamentRef.update({
        "bracket/thirdPlacePlayers": thirdPlacePlayers,
        "bracket/thirdPlaceStatus": "scheduled"
      });
      return;
    }

    const thirdPlaceResult = await readCompletedWinners(
      tournamentDate, Object.values(rounds.thirdPlace.matches || {})
    );
    if (!thirdPlaceResult) return;

    if (!rounds.final) {
      await saveNextStage(
        tournamentDate, "final", "GRAND FINAL",
        finalists, getFixedRoundStart(tournamentDate, "final")
      );
      await tournamentRef.update({
        "bracket/finalists": finalists,
        "bracket/finalStatus": "scheduled"
      });
      console.log("Grand Final scheduled after third-place match for " + tournamentDate + ".");
      return;
    }
  }

  // Settlement requires both the final and the third-place playoff.
  bracket = (await tournamentRef.child("bracket").once("value")).val() || {};
  rounds = bracket.rounds || {};
  const finalComplete = rounds.final &&
    await stageIsComplete(tournamentDate, rounds.final);
  const thirdPlaceComplete = rounds.thirdPlace &&
    await stageIsComplete(tournamentDate, rounds.thirdPlace);

  if (finalComplete && thirdPlaceComplete) {
    const completed = await tournamentRef.transaction(current => {
      if (!current) return;
      if (current.status === "completed") return current;
      current.status = "completed";
      current.completedAt = Date.now();
      current.bracket = current.bracket || {};
      current.bracket.status = "completed";
      current.bracket.thirdPlaceStatus = "completed";
      return current;
    });
    if (completed.snapshot && completed.snapshot.val() &&
        completed.snapshot.val().status === "completed") {
      await settleTournament(tournamentDate);
    }
    console.log("Tournament progression completed:", tournamentDate);
  }
}

module.exports = { processTournamentProgression };
