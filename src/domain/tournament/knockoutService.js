const crypto = require("crypto");
const { getDatabase } = require("../../config/firebase");
const { TOURNAMENT } = require("../../config/tournament");

const ROUND_ORDER = [
  { key: "round_of_32", label: "Round of 32", matchCount: 16 },
  { key: "round_of_16", label: "Round of 16", matchCount: 8 },
  { key: "quarter_finals", label: "Quarter-finals", matchCount: 4 },
  { key: "semi_finals", label: "Semi-finals", matchCount: 2 },
  { key: "third_place", label: "Third-place match", matchCount: 1 },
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

function semifinalLosers(matches) {
  const losers = [];
  for (const match of matches || []) {
    const winningId = winnerId(match);
    const playerIds = Object.keys(match && match.players || {});
    if (!winningId || playerIds.length !== 2 || !playerIds.includes(winningId)) {
      throw new Error("A completed semifinal must contain exactly two players and one winner.");
    }
    const losingId = playerIds.find(playerId => playerId !== winningId);
    const losingPlayer = match.players[losingId] || {};
    losers.push({
      playerId: losingId,
      displayName: losingPlayer.displayName || "Player",
      sourceMatchId: match.matchId
    });
  }
  if (losers.length !== 2 || new Set(losers.map(player => player.playerId)).size !== 2) {
    throw new Error("The semifinals did not produce two unique third-place contenders.");
  }
  return losers;
}

function createRoundMatchId(roundKey, number) {
  return "knockout_" + roundKey + "_match_" + String(number).padStart(2, "0");
}

function createRoundMatches(round, entrants, now) {
  const shuffled = shuffle(entrants);
  const matches = {};

  for (let index = 0; index < round.matchCount; index += 1) {
    const matchNumber = index + 1;
    const matchId = createRoundMatchId(round.key, matchNumber);
    const first = shuffled[index * 2];
    const second = shuffled[index * 2 + 1];

    matches[matchId] = {
      matchId,
      tournamentDate: null,
      stage: round.key,
      roundLabel: round.label,
      matchNumber,
      status: "pending_schedule",
      scheduledAt: null,
      playerCount: 2,
      boardSelectionSeconds: TOURNAMENT.BOARD_SELECTION_SECONDS,
      boardSelectionEndsAt: null,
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
      gameStartedAt: null,
      gameFinishedAt: null,
      createdAt: now
    };
  }

  return matches;
}

function preliminaryWinners(matches) {
  const winners = [];
  for (let groupNumber = 1; groupNumber <= 32; groupNumber += 1) {
    const groupId = "group_" + String(groupNumber).padStart(2, "0");
    const match = matches && matches["preliminary_" + groupId];
    const id = match && winnerId(match);
    if (!match || match.status !== "completed" || !id) return null;

    winners.push({
      playerId: id,
      displayName: (match.players && match.players[id] && match.players[id].displayName) || "Player",
      sourceMatchId: match.matchId
    });
  }

  if (new Set(winners.map(player => player.playerId)).size !== 32) {
    throw new Error("Preliminary stage did not produce 32 unique winners.");
  }
  return winners;
}

async function advanceKnockout(tournamentDate) {
  const ref = getDatabase().ref("tournaments/" + tournamentDate);
  let outcome = "waiting_for_preliminary";
  let response = {};

  const result = await ref.transaction(tournament => {
    outcome = "waiting_for_preliminary";
    response = {};
    if (!tournament) {
      outcome = "tournament_missing";
      return;
    }

    tournament.matches = tournament.matches || {};
    let knockout = tournament.knockout || {
      status: "waiting_for_preliminary",
      currentRound: null,
      rounds: {}
    };

    if (knockout.status === "completed") {
      outcome = "tournament_completed";
      response.champion = knockout.champion || null;
      return tournament;
    }

    if (!knockout.rounds || !knockout.rounds.round_of_32) {
      const entrants = preliminaryWinners(tournament.matches);
      if (!entrants) return;
      const firstRound = ROUND_ORDER[0];
      const matches = createRoundMatches(firstRound, entrants, Date.now());
      for (const [matchId, match] of Object.entries(matches)) {
        match.tournamentDate = tournamentDate;
        tournament.matches[matchId] = match;
      }

      knockout = {
        status: "in_progress",
        currentRound: firstRound.key,
        createdAt: Date.now(),
        rounds: {
          [firstRound.key]: {
            label: firstRound.label,
            matchCount: firstRound.matchCount,
            status: "pending_schedule",
            matches: Object.keys(matches)
          }
        }
      };
      tournament.knockout = knockout;
      outcome = "round_created";
      response = { round: firstRound.key, matchCount: firstRound.matchCount };
      return tournament;
    }

    const currentIndex = ROUND_ORDER.findIndex(round => round.key === knockout.currentRound);
    if (currentIndex < 0) {
      outcome = "invalid_round";
      return;
    }

    const currentRound = ROUND_ORDER[currentIndex];
    const currentRecord = knockout.rounds[knockout.currentRound];
    const matchIds = currentRecord && currentRecord.matches || [];
    if (matchIds.length !== currentRound.matchCount) {
      outcome = "incomplete_round_definition";
      return;
    }

    const completedMatches = matchIds.map(matchId => tournament.matches[matchId]);
    if (completedMatches.some(match => !match || match.status !== "completed" || !winnerId(match))) {
      outcome = "waiting_for_round";
      response.round = currentRound.key;
      return tournament;
    }

    const winners = completedMatches.map(match => {
      const id = winnerId(match);
      return {
        playerId: id,
        displayName: (match.players && match.players[id] && match.players[id].displayName) || "Player",
        sourceMatchId: match.matchId
      };
    });

    if (currentRound.key === "semi_finals") {
      const losers = semifinalLosers(completedMatches);
      const thirdPlaceRound = ROUND_ORDER[currentIndex + 1];
      const thirdPlaceMatches = createRoundMatches(thirdPlaceRound, losers, Date.now());
      for (const [matchId, match] of Object.entries(thirdPlaceMatches)) {
        match.tournamentDate = tournamentDate;
        tournament.matches[matchId] = match;
      }

      currentRecord.status = "completed";
      currentRecord.completedAt = Date.now();
      knockout.finalists = winners;
      knockout.rounds[thirdPlaceRound.key] = {
        label: thirdPlaceRound.label,
        matchCount: thirdPlaceRound.matchCount,
        status: "pending_schedule",
        matches: Object.keys(thirdPlaceMatches)
      };
      knockout.currentRound = thirdPlaceRound.key;
      tournament.knockout = knockout;
      outcome = "round_created";
      response = { round: thirdPlaceRound.key, matchCount: thirdPlaceRound.matchCount };
      return tournament;
    }

    if (currentRound.key === "third_place") {
      const finalists = knockout.finalists;
      if (!Array.isArray(finalists) || finalists.length !== 2 ||
          new Set(finalists.map(player => player.playerId)).size !== 2) {
        outcome = "invalid_finalists";
        return;
      }

      const grandFinalRound = ROUND_ORDER[currentIndex + 1];
      const finalMatches = createRoundMatches(grandFinalRound, finalists, Date.now());
      for (const [matchId, match] of Object.entries(finalMatches)) {
        match.tournamentDate = tournamentDate;
        tournament.matches[matchId] = match;
      }

      currentRecord.status = "completed";
      currentRecord.completedAt = Date.now();
      knockout.rounds[grandFinalRound.key] = {
        label: grandFinalRound.label,
        matchCount: grandFinalRound.matchCount,
        status: "pending_schedule",
        matches: Object.keys(finalMatches)
      };
      knockout.currentRound = grandFinalRound.key;
      tournament.knockout = knockout;
      outcome = "round_created";
      response = { round: grandFinalRound.key, matchCount: grandFinalRound.matchCount };
      return tournament;
    }

    if (currentRound.key === "grand_final") {
      knockout.status = "completed";
      knockout.champion = winners[0];
      knockout.completedAt = Date.now();
      currentRecord.status = "completed";
      currentRecord.completedAt = Date.now();
      tournament.knockout = knockout;
      outcome = "tournament_completed";
      response.champion = winners[0];
      return tournament;
    }

    const nextRound = ROUND_ORDER[currentIndex + 1];
    if (knockout.rounds[nextRound.key]) {
      outcome = "round_already_created";
      response.round = nextRound.key;
      return tournament;
    }

    const nextMatches = createRoundMatches(nextRound, winners, Date.now());
    for (const [matchId, match] of Object.entries(nextMatches)) {
      match.tournamentDate = tournamentDate;
      tournament.matches[matchId] = match;
    }

    currentRecord.status = "completed";
    currentRecord.completedAt = Date.now();
    knockout.rounds[nextRound.key] = {
      label: nextRound.label,
      matchCount: nextRound.matchCount,
      status: "pending_schedule",
      matches: Object.keys(nextMatches)
    };
    knockout.currentRound = nextRound.key;
    tournament.knockout = knockout;
    outcome = "round_created";
    response = { round: nextRound.key, matchCount: nextRound.matchCount };
    return tournament;
  });

  return {
    success: result.committed || outcome === "waiting_for_preliminary" ||
      outcome === "waiting_for_round" || outcome === "tournament_missing",
    status: outcome,
    ...response,
    tournament: result.snapshot.val()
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
  semifinalLosers,
  advanceKnockout,
  getKnockoutBracket
};
