const crypto = require("crypto");
const { db } = require("../config/firebase");
const { createMatch } = require("./matchService");

const {
  ENTRY_FEE,
  PRIZE_SPLIT,
  createGroups,
  createGroupSchedule
} = require("./tournamentConfig");

const MIN_PLAYERS = 32;
const MAX_PLAYERS = 320;
const TIME_ZONE_OFFSET_HOURS = 3;

// Registration closes at 4:20 PM Addis Ababa time on the tournament date.
// Calculate it from the date itself instead of trusting a possibly missing
// or malformed Firebase registrationClosesAt field.
function getRegistrationDeadline(tournamentDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(tournamentDate || ""))) {
    return null;
  }

  const [year, month, day] = tournamentDate.split("-").map(Number);
  const dateCheck = new Date(Date.UTC(year, month - 1, day));

  if (
    dateCheck.getUTCFullYear() !== year ||
    dateCheck.getUTCMonth() !== month - 1 ||
    dateCheck.getUTCDate() !== day
  ) {
    return null;
  }

  return Date.UTC(year, month - 1, day, 16 - TIME_ZONE_OFFSET_HOURS, 20, 0);
}

// The preliminary matches start at 4:30 PM Addis Ababa time.
function getDefaultTournamentStart(tournamentDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(tournamentDate || ""))) {
    return null;
  }

  const [year, month, day] = tournamentDate.split("-").map(Number);
  const dateCheck = new Date(Date.UTC(year, month - 1, day));

  if (
    dateCheck.getUTCFullYear() !== year ||
    dateCheck.getUTCMonth() !== month - 1 ||
    dateCheck.getUTCDate() !== day
  ) {
    return null;
  }

  return Date.UTC(year, month - 1, day, 16 - TIME_ZONE_OFFSET_HOURS, 30, 0);
}

function hasValidTimestamp(value) {
  const timestamp = Number(value);
  return value !== null && value !== undefined && value !== "" &&
    Number.isFinite(timestamp) && timestamp > 0;
}

// Close registration and freeze the financial snapshot independently of assignment.
// This transaction is idempotent: once the snapshot exists, it is never recalculated.
async function freezeTournamentRegistration(tournamentDate) {
  const tournamentRef = db.ref(`tournaments/${tournamentDate}`);
  const deadline = getRegistrationDeadline(tournamentDate);
  if (deadline === null) throw new Error(`Invalid tournament date: ${tournamentDate}`);
  if (Date.now() < deadline) return null;

  const preflight = await tournamentRef.once("value");
  if (!preflight.exists()) return null;
  const seed = preflight.val() || {};

  const result = await tournamentRef.transaction(current => {
    const source = current && typeof current === "object" ? current : seed;
    if (!source || typeof source !== "object") return;
    if (source.status === "cancelled") return source;

    // Never overwrite a previously frozen snapshot.
    if (source.prizePoolSnapshot) {
      if (source.registrationOpen === true) {
        return {
          ...source,
          registrationOpen: false,
          registrationClosesAt: deadline,
          registrationClosedAt: source.registrationClosedAt || Date.now()
        };
      }
      return source;
    }

    const registrations = source.registrations || {};
    const players = Object.entries(registrations).filter(([id, entry]) =>
      entry && entry.status === "registered" &&
      String(entry.telegramId || id) === String(id)
    );
    const money = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
    const grossPot = money(players.reduce((total, [id, entry]) =>
      total + Number(entry.entryFee || source.entryFee || ENTRY_FEE), 0));
    const fourthRefund = grossPot > 0 ? Number(source.entryFee || ENTRY_FEE) : 0;
    const distributablePot = Math.max(0, money(grossPot - fourthRefund));
    const closedAt = Date.now();

    return {
      ...source,
      registrationClosesAt: deadline,
      registrationOpen: false,
      registrationClosedAt: source.registrationClosedAt || closedAt,
      prizePoolSnapshot: {
        tournamentDate,
        registeredPlayers: players.length,
        grossPot,
        distributablePot,
        amounts: {
          first: money(distributablePot * PRIZE_SPLIT.first / 100),
          second: money(distributablePot * PRIZE_SPLIT.second / 100),
          third: money(distributablePot * PRIZE_SPLIT.third / 100),
          fourth: fourthRefund,
          house: money(distributablePot * PRIZE_SPLIT.house / 100)
        },
        lockedAt: closedAt
      }
    };
  });

  const frozen = result.snapshot.val();
  if (frozen?.prizePoolSnapshot) {
    console.log(
      `Registration frozen for ${tournamentDate}: ${frozen.prizePoolSnapshot.registeredPlayers} players; gross pot ${frozen.prizePoolSnapshot.grossPot} Br.`
    );
  }
  return frozen || null;
}

// Assign a tournament once its Addis Ababa registration deadline has passed.
// The deadline is derived from the tournament date, so missing or stale
// registrationClosesAt data cannot silently prevent the assignment scan.
async function assignTournamentPlayers(tournamentDate) {
  const tournamentRef = db.ref(`tournaments/${tournamentDate}`);
  const deadline = getRegistrationDeadline(tournamentDate);

  if (deadline === null) {
    throw new Error(`Invalid tournament date: ${tournamentDate}`);
  }

  // Freeze registration and prize figures before attempting any assignment.
  await freezeTournamentRegistration(tournamentDate);

  // Read the exact tournament node first and log a safe, read-only diagnostic.
  // This distinguishes a missing path from an empty registrations list without
  // exposing credentials or changing any tournament data.
  const preflight = await tournamentRef.once("value");
  if (!preflight.exists()) {
    console.error("ASSIGNMENT READ DIAGNOSTIC", JSON.stringify({
      expectedPath: `tournaments/${tournamentDate}`,
      exactTournamentExists: false
    }));
    return null;
  }

  const preflightTournament = preflight.val() || {};
  const preflightRegistrations = preflightTournament.registrations || {};
  console.log("ASSIGNMENT READ DIAGNOSTIC", JSON.stringify({
    expectedPath: `tournaments/${tournamentDate}`,
    databaseURLHost: (() => {
      try { return new URL(process.env.FIREBASE_DATABASE_URL).host; }
      catch (_) { return "missing-or-invalid-database-url"; }
    })(),
    exactTournamentExists: true,
    registrationCount: Object.keys(preflightRegistrations).length,
    registeredCount: Object.values(preflightRegistrations).filter(p => p && p.status === "registered").length
  }));

  // The preflight read confirms that this tournament exists. RTDB may
  // invoke the transaction callback first with a local null before loading
  // the server value. Use the confirmed snapshot for that initial invocation;
  // if the server value differs, RTDB retries with its authoritative value.
  const transactionSeed = preflightTournament;

  const result = await tournamentRef.transaction((current) => {
    const source = current && typeof current === "object"
      ? current
      : transactionSeed;

    if (!source || typeof source !== "object") {
      console.error(`Assignment transaction has no usable tournament data at tournaments/${tournamentDate}`);
      return;
    }

    // A completed or already-attempted tournament must never be assigned twice.
    if (source.assignmentsCreatedAt || source.assignmentAttemptedAt) {
      return source;
    }

    // Always use the canonical 4:20 PM Addis Ababa deadline.
    if (Date.now() < deadline) {
      return source;
    }

    if (source.status === "cancelled") return source;

    const registrations = source.registrations || {};
    const players = Object.entries(registrations)
      .filter(([id, registration]) =>
        registration &&
        registration.status === "registered" &&
        String(registration.telegramId || id) === String(id)
      )
      .map(([id, registration]) => ({
        telegramId: String(id),
        registeredAt: registration.registeredAt || null,
        isSimulator: registration.isSimulator === true,
        displayName: registration.displayName ||
          (registration.username
            ? "@" + String(registration.username).replace(/^@/, "")
            : registration.firstName || registration.first_name || null),
        username: registration.username || null
      }));

    // Assignment consumes the immutable snapshot created by the close step.
    // It must never recalculate or overwrite financial figures.
    if (!source.prizePoolSnapshot) return source;
    if (Number(source.prizePoolSnapshot.registeredPlayers) !== players.length) {
      console.error(`Frozen registration count does not match registrations for ${tournamentDate}; assignment paused.`);
      return source;
    }

    const updated = JSON.parse(JSON.stringify(source));
    updated.registrationOpen = false;
    updated.assignmentAttemptedAt = updated.assignmentAttemptedAt || Date.now();
    updated.assignmentPlayerCount = Number(source.prizePoolSnapshot.registeredPlayers);
    updated.assignmentPlayerCount = players.length;

    if (players.length < MIN_PLAYERS) {
      updated.status = "insufficient_players";
      updated.assignmentError =
        `Only ${players.length} players registered. At least ${MIN_PLAYERS} are required.`;
      return updated;
    }

    if (players.length > MAX_PLAYERS) {
      updated.status = "capacity_exceeded";
      updated.assignmentError =
        `There are ${players.length} registrations. Maximum capacity is ${MAX_PLAYERS}.`;
      return updated;
    }

    const startsAt = hasValidTimestamp(source.startsAt)
      ? Number(source.startsAt)
      : getDefaultTournamentStart(tournamentDate);

    if (!startsAt || !Number.isFinite(startsAt)) {
      updated.assignmentError =
        `Cannot create group schedule: invalid tournament start time for ${tournamentDate}.`;
      updated.status = "assignment_failed";
      return updated;
    }

    updated.startsAt = startsAt;

    const groups = createGroups(players);
    const schedule = createGroupSchedule(new Date(startsAt));

    const savedGroups = {};
    const playerAssignments = {};

    groups.forEach((group, index) => {
      const groupNumber = group.groupNumber;
      const scheduledAt = schedule[index].startTime;
      const matchId = crypto.randomUUID();

      savedGroups[groupNumber] = {
        groupNumber,
        matchId,
        scheduledAt,
        status: "scheduled",
        players: group.players
      };

      group.players.forEach((player) => {
        playerAssignments[player.telegramId] = {
          tournamentId: tournamentDate,
          groupNumber,
          matchId,
          scheduledAt,
          status: "assigned"
        };
      });
    });

    updated.groups = savedGroups;
    updated.playerAssignments = playerAssignments;
    updated.totalPlayers = players.length;
    updated.totalGroups = groups.length;
    updated.assignmentsCreatedAt = Date.now();
    updated.status = "assigned";
    delete updated.assignmentError;

    return updated;
  });

  const tournament = result.snapshot.val();

  // Prepare every preliminary match as soon as assignments are finalized.
  // The game scheduler still checks/repairs these records before match time.
  if (tournament?.assignmentsCreatedAt && tournament.groups) {
    await Promise.all(Object.values(tournament.groups).map(async group => {
      try {
        await createMatch(tournamentDate, group);
      } catch (error) {
        console.error(
          "Unable to prepare match " + group.matchId + ":",
          error.message
        );
      }
    }));
  }

  if (tournament?.assignmentsCreatedAt) {
    console.log(
      `Assignments completed for ${tournamentDate}: ${tournament.totalPlayers} players in ${tournament.totalGroups} groups.`
    );
  } else if (tournament?.assignmentError) {
    console.error(`Assignment issue for ${tournamentDate}: ${tournament.assignmentError}`);
  } else if (tournament && Date.now() < deadline) {
    console.log(
      `Assignment for ${tournamentDate} is waiting until the 4:20 PM Addis Ababa registration deadline.`
    );
  }

  return tournament;
}

// Check only today's and yesterday's tournament records. This preserves
// recovery after a restart without downloading the entire tournaments tree.
function getAddisDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Addis_Ababa",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const values = {};
  for (const part of parts) values[part.type] = part.value;
  return `${values.year}-${values.month}-${values.day}`;
}

async function closeExpiredTournaments() {
  const today = getAddisDate();
  const [year, month, day] = today.split("-").map(Number);
  const yesterday = new Date(Date.UTC(year, month - 1, day - 1))
    .toISOString().slice(0, 10);
  const now = Date.now();

  for (const tournamentDate of [yesterday, today]) {
    const snapshot = await db.ref(`tournaments/${tournamentDate}`).once("value");
    if (!snapshot.exists()) continue;
    const tournament = snapshot.val();
    if (!tournament ||
        tournament.assignmentsCreatedAt ||
        tournament.assignmentAttemptedAt ||
        tournament.status === "cancelled") {
      continue;
    }

    const deadline = getRegistrationDeadline(tournamentDate);
    if (deadline === null) {
      console.error(`Skipping tournament with invalid date key: ${tournamentDate}`);
      continue;
    }

    if (deadline <= now) {
      try {
        await assignTournamentPlayers(tournamentDate);
      } catch (error) {
        console.error(
          `Assignment failed for ${tournamentDate}:`,
          error
        );
      }
    }
  }
}

module.exports = {
  assignTournamentPlayers,
  closeExpiredTournaments,
  freezeTournamentRegistration
};
