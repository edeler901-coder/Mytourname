function tournamentPath(date) {
  return `tournaments/${date}`;
}

function registrationPath(date, telegramId) {
  return `${tournamentPath(date)}/registrations/${telegramId}`;
}

function assignmentsPath(date) {
  return `${tournamentPath(date)}/assignments`;
}

function groupsPath(date) {
  return `${tournamentPath(date)}/groups`;
}

function matchPath(date, matchId) {
  return `${tournamentPath(date)}/matches/${matchId}`;
}

module.exports = {
  tournamentPath,
  registrationPath,
  assignmentsPath,
  groupsPath,
  matchPath
};
