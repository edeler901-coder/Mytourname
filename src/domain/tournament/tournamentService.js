const { getDatabase } = require("../../config/firebase");
const { TOURNAMENT } = require("../../config/tournament");
const { getAddisDateKey } = require("../../utils/addisTime");

function addDays(dateKey, days) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function getNextTournamentDate() {
  return addDays(getAddisDateKey(), 1);
}

async function ensureTournament(tournamentDate = getNextTournamentDate()) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tournamentDate)) {
    throw new TypeError("Invalid tournament date.");
  }

  const ref = getDatabase().ref("tournaments/" + tournamentDate);
  const createdAt = Date.now();

  const result = await ref.transaction(existing => {
    if (existing) return existing;

    return {
      id: tournamentDate,
      tournamentDate,
      timeZone: TOURNAMENT.TIME_ZONE,
      entryFee: TOURNAMENT.ENTRY_FEE,
      registrationOpen: true,
      status: "registration",
      createdAt,
      groups: null,
      assignments: null,
      assignmentsCreatedAt: null,
      registrationClosedAt: null
    };
  });

  if (!result.committed || !result.snapshot.exists()) {
    throw new Error("Unable to create or load the tournament record.");
  }

  return result.snapshot.val();
}

module.exports = {
  addDays,
  getNextTournamentDate,
  ensureTournament
};
