
const crypto = require("crypto");

// Tournament settings
const ENTRY_FEE = 200;
const TOTAL_GROUPS = 32;
const GROUP_INTERVAL_MINUTES = 5;

const FIXED_ROUND_STARTS = {
  round32: { hour: 19, minute: 15 },
  round16: { hour: 20, minute: 40 },
  quarterfinals: { hour: 21, minute: 25 },
  semifinals: { hour: 21, minute: 50 },
  thirdPlace: { hour: 22, minute: 5 },
  final: { hour: 22, minute: 15 }
};

// Convert a fixed Addis Ababa tournament time to a UTC timestamp.
// Addis Ababa is UTC+3 and does not observe daylight-saving changes.
function getFixedRoundStart(tournamentDate, roundKey) {
  const match = String(tournamentDate || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const time = FIXED_ROUND_STARTS[roundKey];
  if (!match || !time) {
    throw new Error("Invalid tournament date or round key for fixed schedule.");
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dateCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    dateCheck.getUTCFullYear() !== year ||
    dateCheck.getUTCMonth() !== month - 1 ||
    dateCheck.getUTCDate() !== day
  ) {
    throw new Error("Invalid tournament date for fixed schedule.");
  }

  return Date.UTC(year, month - 1, day, time.hour - 3, time.minute, 0, 0);
}

const PRIZE_SPLIT = {
  first: 50,
  second: 30,
  third: 10,
  house: 10
};

// Randomly shuffle players
function shufflePlayers(players) {
  const shuffled = [...players];

  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);

    [shuffled[i], shuffled[j]] = [
      shuffled[j],
      shuffled[i]
    ];
  }

  return shuffled;
}

// Divide players into 32 balanced groups
function createGroups(players) {
  if (!Array.isArray(players) || players.length < TOTAL_GROUPS) {
    throw new Error("At least 32 players are required.");
  }

  const shuffled = shufflePlayers(players);

  const groups = Array.from(
    { length: TOTAL_GROUPS },
    (_, index) => ({
      groupNumber: index + 1,
      players: []
    })
  );

  shuffled.forEach((player, index) => {
    groups[index % TOTAL_GROUPS].players.push(player);
  });

  return groups;
}

// Create preliminary round schedule: one match every five minutes.
function createGroupSchedule(startTime) {
  const schedule = [];

  for (let i = 0; i < TOTAL_GROUPS; i++) {
    const gameTime = new Date(
      startTime.getTime() +
      i * GROUP_INTERVAL_MINUTES * 60 * 1000
    );

    schedule.push({
      groupNumber: i + 1,
      startTime: gameTime.toISOString(),
      status: "scheduled"
    });
  }

  return schedule;
}

// Random knockout pairings
function createPairings(qualifiers) {
  if (!Array.isArray(qualifiers) || qualifiers.length < 2) {
    throw new Error("At least two qualifiers are required.");
  }

  const shuffled = shufflePlayers(qualifiers);
  const matches = [];

  for (let i = 0; i < shuffled.length; i += 2) {
    matches.push({
      matchId: crypto.randomUUID(),
      player1: shuffled[i],
      player2: shuffled[i + 1] || null,
      winner: null,
      status: "scheduled"
    });
  }

  return matches;
}

// Calculate tournament prizes
function calculatePrizes(totalPot) {
  return {
    first: totalPot * PRIZE_SPLIT.first / 100,
    second: totalPot * PRIZE_SPLIT.second / 100,
    third: totalPot * PRIZE_SPLIT.third / 100,
    house: totalPot * PRIZE_SPLIT.house / 100
  };
}

module.exports = {
  ENTRY_FEE,
  TOTAL_GROUPS,
  PRIZE_SPLIT,
  FIXED_ROUND_STARTS,
  getFixedRoundStart,
  createGroups,
  createGroupSchedule,
  createPairings,
  calculatePrizes
};
