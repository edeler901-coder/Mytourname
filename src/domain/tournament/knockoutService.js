const crypto = require("crypto");
const { getDatabase } = require("../../config/firebase");
const { matchPath } = require("./paths");

const ROUND_ORDER = [
  { key: "round_of_32", label: "Round of 32", matchCount: 16 },
  { key: "round_of_16", label: "Round of 16", matchCount: 8 },
  { key: "quarter_finals", label: "Quarter-finals", matchCount: 4 },
  { key: "semi_finals", label: "Semi-finals", matchCount: 2 },
  { key: "grand_final", label: "Grand Final", matchCount: 1 }
];

function shuffle(values) {
  const result = values.slice();
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = crypto.randomInt(index + 1);
    [result[index], result[swap]] = [result[swap], result[index]];
  }
  return result;
}

function winnerId(match) {
  const winner = match && match.winner;
  if (typeof winner === "string") return winner;
  if (winner && typeof winner.playerId === "string") return winner.playerId;
  if (winner && typeof winner.telegramId === "string") return winner.telegramId;
  return null;
}

function getRoundMatchId(roundKey, number) {
  return "knockout_" + roundKey + "_match_" + String(number).padStart(2, "0");
}

async function readCompletedPreliminaryWinners(tournamentDate) {
  const root = getDatabase().ref("tournaments/" + tournamentDate + "/matches");
  const snapshot = await root.get();
  const matches = snapshot.val() || {};
  const winners = [];

  for (let groupNumber = 1; groupNumber <= 32; groupNumber += 1) {
    const groupId = "group_" + String(groupNumber).padStart(2, "0");
    const match = matches["preliminary_" + groupId];
    const id = match && winnerId(match);
    if (!match || match.status !== "completed" || !id) {
      return { ready: false, winners: [] };
    }
    winners.push({
      playerId: id,
      displayName: (match.players && match.players[id] && match.players[id].displayName) || "Player",
      sourceMatchId: match.matchId
    });
  }

  if (new Set(winners.map(player => player.playerId)).size !== 32) {
    throw new Error("Preliminary stage did not produce 32 unique winners.");
  }

  return { ready: true, winners };
}

function createRoundMatches(round, entrants, now) {
  const shuffled = shuffle(entrants);
  const matches = {};

  for (let index = 0; index < round.matchCount; index += 1) {
    const matchNumber = index + 1;
    const matchId = getRoundMatchId(round.key, matchNumber);
    const first = shuffled[index * 2];
    const second = shuffled[index * 2 + 1];

    matches[matchId] = {
      matchId,
      stage: round.key,
      roundLabel: round.label,
      matchNumber,
      status: "pending_schedule",
      scheduledAt: null,
      playerCount: 2,
      players: {
        [first.playerId]: {
          playerId: first.playerId,
          displayName: first.displayName,
          sourceMatchId: first.sourceMatchId || null
        },
        [second.playerId]: {
          playerId: second.playerId,
          displayName: second.displayName,
          sourceMatchId: second.sourceMatchId || null
        }
      },
      boardSelections: {},
      playerBoards: {},
      calledNumbers: [],
      markedNumbers: {},
      winner: null,
      createdAt: now
    };
  }

  return matches;
}

async function saveRoundMatches(tournamentDate, matches) {
  const updates = {};
  for (const [matchId, match] of Object.entries(matches)) {
    updates[matchPath(tournamentDate, matchId)] = match;
  }
  await getDatabase().ref().update(updates);
}

async function advanceKnockout(tournamentDate) {
  const db = getDatabase();
  const knockoutRef = db.ref("tournaments/" + tournamentDate + "/knockout");
  const knockoutSnapshot = await knockoutRef.get();
  const knockout = knockoutSnapshot.val() || { status: "waiting_for_preliminary" };

  if (!knockout.rounds || !knockout.rounds.round_of_32) {
    const preliminary = await readCompletedPreliminaryWinners(tournamentDate);
    if (!preliminary.ready) {
      return { success: true, status: "waiting_for_preliminary" };
    }

    const firstRound = ROUND_ORDER[0];
    const firstMatches = createRoundMatches(firstRound, preliminary.winners, Date.now());
    await saveRoundMatches(tournamentDate, firstMatches);

    const result = await knockoutRef.transaction(current => {
      if (current && current.rounds && current.rounds.round_of_32) return current;
      return {
        status: "in_progress",
        currentRound: firstRound.key,
        createdAt: Date.now(),
        rounds: {
          [firstRound.key]: {
            label: firstRound.label,
            matchCount: firstRound.matchCount,
            status: "pending_schedule",
            matches: Object.keys(firstMatches)
          }
        }
      };
    });

    return {
      success: true,
      status: "round_created",
      round: firstRound.key,
      matchCount: firstRound.matchCount,
      bracket: result.snapshot.val()
    };
  }

  const current = knockout.currentRound;
  const currentIndex = ROUND_ORDER.findIndex(round => round.key === current);
  if (currentIndex < 0) return { success: false, status: "invalid_round" };

  const currentRound = ROUND_ORDER[currentIndex];
  const currentRecord = knockout.rounds[current];
  const matchIds = currentRecord && currentRecord.matches || [];
  if (matchIds.length !== currentRound.matchCount) {
    return { success: false, status: "incomplete_round_definition" };
  }

  const matchSnapshots = await Promise.all(
    matchIds.map(matchId => db.ref(matchPath(tournamentDate, matchId)).get())
  );
  const completedMatches = matchSnapshots.map(snapshot => snapshot.val());

  if (completedMatches.some(match => !match || match.status !== "completed" || !winnerId(match))) {
    return { success: true, status: "waiting_for_round", round: current };
  }

  const roundWinners = completedMatches.map(match => {
    const id = winnerId(match);
    return {
      playerId: id,
      displayName: (match.players && match.players[id] && match.players[id].displayName) || "Player",
      sourceMatchId: match.matchId
    };
  });

  if (current === "grand_final") {
    const champion = roundWinners[0];
    const result = await knockoutRef.transaction(value => {
      if (value && value.status === "completed") return value;
      value = value || {};
      value.status = "completed";
      value.champion = champion;
      value.completedAt = Date.now();
      return value;
    });
    return { success: true, status: "tournament_completed", champion, bracket: result.snapshot.val() };
  }

  const nextRound = ROUND_ORDER[currentIndex + 1];
  const nextMatches = createRoundMatches(nextRound, roundWinners, Date.now());
  await saveRoundMatches(tournamentDate, nextMatches);

  const result = await knockoutRef.transaction(value => {
    value = value || {};
    value.rounds = value.rounds || {};
    if (value.rounds[nextRound.key]) return value;

    value.rounds[current].status = "completed";
    value.rounds[current].completedAt = Date.now();
    value.rounds[nextRound.key] = {
      label: nextRound.label,
      matchCount: nextRound.matchCount,
      status: "pending_schedule",
      matches: Object.keys(nextMatches)
    };
    value.currentRound = nextRound.key;
    return value;
  });

  return {
    success: true,
    status: "round_created",
    round: nextRound.key,
    matchCount: nextRound.matchCount,
    bracket: result.snapshot.val()
  };
}

async function getKnockoutBracket(tournamentDate) {
  const snapshot = await getDatabase()
    .ref("tournaments/" + tournamentDate + "/knockout")
    .get();
  return snapshot.exists() ? snapshot.val() : null;
}

module.exports = {
  ROUND_ORDER,
  advanceKnockout,
  getKnockoutBracket
};
