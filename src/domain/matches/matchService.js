const { getDatabase } = require("../../config/firebase");
const { TOURNAMENT } = require("../../config/tournament");
const { matchPath } = require("../tournament/paths");

function createMatchId(groupId) {
  return "preliminary_" + groupId;
}

async function ensureGroupMatch(tournamentDate, group) {
  const matchId = createMatchId(group.groupId);
  const ref = getDatabase().ref(matchPath(tournamentDate, matchId));
  const createdAt = Date.now();

  const result = await ref.transaction(existing => {
    if (existing) return existing;

    const players = group.players || {};
    return {
      matchId,
      tournamentDate,
      stage: "preliminary",
      groupId: group.groupId,
      groupNumber: group.groupNumber,
      scheduledAt: Number(group.scheduledAt),
      status: "scheduled",
      boardSelectionSeconds: TOURNAMENT.BOARD_SELECTION_SECONDS,
      boardSelectionEndsAt: null,
      createdAt,
      playerCount: Number(group.playerCount || Object.keys(players).length),
      players,
      boardSelections: {},
      playerBoards: {},
      calledNumbers: [],
      markedNumbers: {},
      winner: null,
      gameStartedAt: null,
      gameFinishedAt: null
    };
  });

  if (!result.snapshot.exists()) {
    throw new Error("Unable to create match " + matchId);
  }

  return { matchId, match: result.snapshot.val() };
}

async function getMatch(tournamentDate, matchId) {
  const snapshot = await getDatabase().ref(matchPath(tournamentDate, matchId)).get();
  return snapshot.exists() ? snapshot.val() : null;
}

module.exports = { createMatchId, ensureGroupMatch, getMatch };
