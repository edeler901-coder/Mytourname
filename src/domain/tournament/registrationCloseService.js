const { getDatabase } = require("../../config/firebase");
const { getAddisDateKey } = require("../../utils/addisTime");
const { getNextTournamentDate } = require("./tournamentService");

async function closeExpiredRegistration(tournamentDate = getNextTournamentDate()) {
  const ref = getDatabase().ref("tournaments/" + tournamentDate);
  const closedAt = Date.now();
  let outcome = "unknown";

  const result = await ref.transaction(tournament => {
    outcome = "unknown";
    if (!tournament) {
      outcome = "tournament_missing";
      return;
    }

    if (tournament.registrationOpen === false) {
      outcome = "already_closed";
      return tournament;
    }

    const today = getAddisDateKey();
    if (tournamentDate > today) {
      outcome = "not_due";
      return tournament;
    }

    tournament.registrationOpen = false;
    tournament.registrationClosedAt = closedAt;
    tournament.status = "registration_closed";
    outcome = "closed";
    return tournament;
  });

  return {
    success: outcome === "closed" || outcome === "already_closed",
    outcome,
    tournament: result.snapshot.val() || null
  };
}

module.exports = { closeExpiredRegistration };
