const crypto = require("crypto");
const { getDatabase } = require("../../config/firebase");
const { TOURNAMENT } = require("../../config/tournament");

const GROUP_COUNT = TOURNAMENT.PRELIMINARY_GROUP_COUNT;
const MINIMUM_PLAYERS = GROUP_COUNT;

function shuffle(values) {
  const items = values.slice();

  for (let index = items.length - 1; index > 0; index -= 1) {
    const random = crypto.randomInt(index + 1);
    [items[index], items[random]] = [items[random], items[index]];
  }

  return items;
}

function normalizeRegistrations(registrations) {
  if (!registrations || typeof registrations !== "object") return [];

  return Object.entries(registrations)
    .filter(([, record]) =>
      record &&
      record.status === "registered" &&
      typeof (record.playerId || record.telegramId) === "string"
    )
    .map(([key, record]) => ({
      playerId: String(record.playerId || record.telegramId || key),
      displayName: String(record.displayName || record.username || "Player"),
      username: record.username || null,
      registeredAt: Number(record.registeredAt || 0),
      entryFee: Number(record.entryFee || TOURNAMENT.ENTRY_FEE)
    }))
    .filter(player =>
      player.playerId.length > 0 &&
      Number.isSafeInteger(player.entryFee) &&
      player.entryFee === TOURNAMENT.ENTRY_FEE
    );
}

function getAddisTimestamp(dateKey, hour, minute) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return Date.UTC(year, month - 1, day, hour - 3, minute, 0, 0);
}

function createGroupAssignments(players, createdAt, tournamentDate) {
  const shuffled = shuffle(players);
  const groups = {};
  const assignments = {};
  const firstSlotMinutes = 16 * 60 + 30;
  const slotIntervalMinutes = 10;

  for (let number = 1; number <= GROUP_COUNT; number += 1) {
    const groupId = "group_" + String(number).padStart(2, "0");
    const slot = Math.floor((number - 1) / 2);
    const totalMinutes = firstSlotMinutes + slot * slotIntervalMinutes;
    const hour = Math.floor(totalMinutes / 60);
    const minute = totalMinutes % 60;
    const scheduledAt = getAddisTimestamp(tournamentDate, hour, minute);

    groups[groupId] = {
      groupId,
      groupNumber: number,
      status: "scheduled",
      scheduledAt,
      createdAt,
      playerCount: 0,
      players: {}
    };
  }

  shuffled.forEach((player, index) => {
    const groupNumber = (index % GROUP_COUNT) + 1;
    const groupId = "group_" + String(groupNumber).padStart(2, "0");
    const playerRecord = {
      playerId: player.playerId,
      displayName: player.displayName,
      username: player.username,
      registeredAt: player.registeredAt
    };

    groups[groupId].players[player.playerId] = playerRecord;
    groups[groupId].playerCount += 1;
    assignments[player.playerId] = {
      playerId: player.playerId,
      groupId,
      groupNumber,
      assignedAt: createdAt
    };
  });

  return { groups, assignments };
}

async function createPreliminaryAssignments(tournamentDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(tournamentDate))) {
    throw new TypeError("Invalid tournament date.");
  }

  const ref = getDatabase().ref("tournaments/" + tournamentDate);
  let outcome = "unknown";
  let eligibleCount = 0;

  const result = await ref.transaction(tournament => {
    outcome = "unknown";
    eligibleCount = 0;

    if (!tournament) {
      outcome = "tournament_missing";
      return;
    }

    if (tournament.assignmentsCreatedAt && tournament.assignments) {
      outcome = "already_assigned";
      return tournament;
    }

    if (tournament.registrationOpen !== false) {
      outcome = "registration_still_open";
      return;
    }

    const players = normalizeRegistrations(tournament.registrations);
    eligibleCount = players.length;

    if (eligibleCount < MINIMUM_PLAYERS) {
      outcome = "not_enough_players";
      return;
    }

    const createdAt = Date.now();
    const generated = createGroupAssignments(players, createdAt, tournamentDate);

    tournament.groups = generated.groups;
    tournament.assignments = generated.assignments;
    tournament.assignmentsCreatedAt = createdAt;
    tournament.assignmentVersion = 1;
    tournament.assignedPlayerCount = eligibleCount;
    tournament.preliminaryGroupCount = GROUP_COUNT;
    tournament.status = "assigned";
    outcome = "created";

    return tournament;
  });

  const tournament = result.snapshot.val();

  if (outcome === "created" || outcome === "already_assigned") {
    return {
      success: true,
      alreadyAssigned: outcome === "already_assigned",
      playerCount: Number(tournament.assignedPlayerCount || 0),
      groupCount: GROUP_COUNT,
      groups: tournament.groups
    };
  }

  const errors = {
    tournament_missing: "Tournament does not exist.",
    registration_still_open: "Registration must close before group assignment.",
    not_enough_players: "At least " + MINIMUM_PLAYERS + " registered players are required. Found " + eligibleCount + "."
  };

  return {
    success: false,
    reason: outcome,
    playerCount: eligibleCount,
    requiredPlayerCount: MINIMUM_PLAYERS,
    message: errors[outcome] || "Group assignment was not completed."
  };
}

module.exports = {
  GROUP_COUNT,
  MINIMUM_PLAYERS,
  normalizeRegistrations,
  createGroupAssignments,
  createPreliminaryAssignments
};
