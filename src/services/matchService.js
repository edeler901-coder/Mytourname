const { db } = require("../config/firebase");
const { getPlayerDisplayName, getCachedPlayerDisplayName } = require("./playerNames");
const {
  TOTAL_BOARDS,
  ensureBoardCatalog
} = require("./boardCatalog");
// =====================================
// BINGO CHAMPIONS - GAME ENGINE
// =====================================

const TOTAL_NUMBERS = 75;
const DRAW_INTERVAL_MS = 4000;
const BOARD_SELECTION_MS = 60000;

const COLUMNS = ["B", "I", "N", "G", "O"];

let catalogPromise = null;

async function initializeCatalog() {
  if (!catalogPromise) {
    catalogPromise = ensureBoardCatalog().catch(error => {
      catalogPromise = null;
      throw error;
    });
  }

  return catalogPromise;
}
let boardCatalogCache = null;
async function getPermanentBoard(boardNumber) {
  if (!boardCatalogCache) {
    const all = await db.ref("gameConfig/boardCatalog").once("value");
    boardCatalogCache = all.val() || {};
  }
  let board = boardCatalogCache[boardNumber];
  if (!board || !board.card) {
    const snapshot = await db.ref(`gameConfig/boardCatalog/${boardNumber}`).once("value");
    board = snapshot.val();
    if (board && board.card) boardCatalogCache[boardNumber] = board;
  }
  if (!board || !board.card) throw new Error(`Permanent board ${boardNumber} not found.`);
  return board;
}

// Read-only shared cache (1s) used by player polls. Writers never use it.
const matchReadCache = new Map();
function readMatchValue(tournamentDate, matchId, useCache) {
  const key = tournamentDate + "_" + matchId;
  if (useCache) {
    const hit = matchReadCache.get(key);
    if (hit && Date.now() - hit.at < 1000) return hit.promise;
  }
  const promise = db.ref(`tournaments/${tournamentDate}/matches/${matchId}`).once("value").then(s => s.val());
  if (useCache) {
    matchReadCache.set(key, { at: Date.now(), promise });
    promise.catch(() => matchReadCache.delete(key));
  }
  return promise;
}

function generateNumberPool() {
  const numbers = [];

  for (let i = 1; i <= TOTAL_NUMBERS; i++) {
    numbers.push(i);
  }

  for (let i = numbers.length - 1; i > 0; i--) {
    const j = require("crypto").randomInt(i + 1);
    [numbers[i], numbers[j]] = [numbers[j], numbers[i]];
  }

  return numbers;
}

function getLetter(number) {
  if (number <= 15) return "B";
  if (number <= 30) return "I";
  if (number <= 45) return "N";
  if (number <= 60) return "G";
  return "O";
}

function getMatchRef(tournamentDate, matchId) {
  return db.ref(
    `tournaments/${tournamentDate}/matches/${matchId}`
  );
}

async function syncTournamentStatusForMatch(tournamentDate, matchId, status) {
  const tournamentRef = db.ref("tournaments/" + tournamentDate);
  const snapshot = await tournamentRef.once("value");
  const tournament = snapshot.val();
  if (!tournament) return;

  const updates = {};
  if (
    ["board_selection", "in_progress"].includes(status) &&
    tournament.status === "assigned"
  ) {
    updates.status = "in_progress";
    updates["bracket/status"] = "in_progress";
  }
  const groups = tournament.groups || {};
  const groupEntry = Object.entries(groups).find(([, entry]) =>
    entry && String(entry.matchId) === String(matchId)
  );

  if (groupEntry) {
    updates["groups/" + groupEntry[0] + "/status"] = status;
  }

  const rounds = tournament.bracket?.rounds || {};
  for (const [roundKey, stage] of Object.entries(rounds)) {
    const matches = stage?.matches || {};
    const stageEntry = Object.entries(matches).find(([, entry]) =>
      entry && String(entry.matchId) === String(matchId)
    );
    if (!stageEntry) continue;

    updates["bracket/rounds/" + roundKey + "/matches/" + stageEntry[0] + "/status"] = status;

    const entries = Object.values(matches);
    const states = await Promise.all(entries.map(async entry => {
      const matchSnapshot = await getMatchRef(tournamentDate, entry.matchId).once("value");
      return matchSnapshot.val()?.status || "scheduled";
    }));

    let stageStatus = "scheduled";
    if (states.length && states.every(value => value === "completed")) {
      stageStatus = "completed";
    } else if (states.includes("in_progress")) {
      stageStatus = "in_progress";
    } else if (states.includes("board_selection")) {
      stageStatus = "board_selection";
    }

    updates["bracket/rounds/" + roundKey + "/status"] = stageStatus;
    if (roundKey === "thirdPlace") {
      updates["bracket/thirdPlaceStatus"] = stageStatus;
    } else if (roundKey === "final") {
      updates["bracket/finalStatus"] = stageStatus;
    }
    break;
  }

  if (Object.keys(updates).length) {
    await tournamentRef.update(updates);
  }
}

async function syncTournamentStatusSafely(tournamentDate, matchId, status) {
  try {
    await syncTournamentStatusForMatch(tournamentDate, matchId, status);
  } catch (error) {
    console.error("Tournament status sync failed:", tournamentDate, matchId, error.message);
  }
}

async function triggerTournamentProgressionSafely(tournamentDate) {
  try {
    // Lazy-load to avoid the matchService <-> bracketProgressionService import cycle.
    const { processTournamentProgression } = require("./bracketProgressionService");
    await processTournamentProgression(tournamentDate);
  } catch (error) {
    console.error("Tournament progression trigger failed:", tournamentDate, error.message);
  }
}

function isAssignedPlayer(match, telegramId) {
  return Array.isArray(match.players) &&
    match.players.some(
      player => String(player.telegramId) === String(telegramId)
    );
}

// =====================================
// CREATE MATCH
// =====================================

async function createMatch(tournamentDate, group) {
  if (
    !tournamentDate ||
    !group ||
    !group.matchId ||
    !Array.isArray(group.players) ||
    !group.players.length ||
    !group.scheduledAt ||
    !Number.isFinite(new Date(group.scheduledAt).getTime())
  ) {
    throw new Error("Invalid match information.");
  }

  await initializeCatalog();

  const matchRef = getMatchRef(tournamentDate, group.matchId);
  let createdOrRepaired = false;

  const result = await matchRef.transaction(current => {
    if (current && current.status !== "scheduled") {
      // Leave active and completed matches completely untouched.
      return;
    }

    if (current) {
      const poolIsValid =
        Array.isArray(current.numberPool) &&
        current.numberPool.length === TOTAL_NUMBERS &&
        new Set(current.numberPool).size === TOTAL_NUMBERS &&
        current.numberPool.every(number =>
          Number.isInteger(number) && number >= 1 && number <= TOTAL_NUMBERS
        );
      const selectionIsValid =
        current.boardSelection &&
        current.boardSelection.selectedBoards &&
        current.boardSelection.playerBoards;

      const scheduledRecordIsHealthy =
        current.matchId === group.matchId &&
        current.scheduledAt === group.scheduledAt &&
        JSON.stringify(current.players) === JSON.stringify(group.players) &&
        Array.isArray(current.drawnNumbers) &&
        current.drawnNumbers.length === 0 &&
        poolIsValid &&
        Number(current.remainingNumbers) === TOTAL_NUMBERS &&
        current.lastCalledNumber == null &&
        selectionIsValid &&
        current.status === "scheduled";

      if (scheduledRecordIsHealthy) return;
    }

    const match = current || {};
    const validNumberPool =
      Array.isArray(match.numberPool) &&
      match.numberPool.length <= TOTAL_NUMBERS &&
      match.numberPool.every(number =>
        Number.isInteger(number) && number >= 1 && number <= TOTAL_NUMBERS
      );

    match.matchId = group.matchId;
    match.tournamentDate = tournamentDate;
    match.groupNumber = group.groupNumber || null;
    match.roundKey = group.roundKey || null;
    match.roundLabel = group.roundLabel ||
      (group.groupNumber ? "GROUP " + group.groupNumber : null);
    match.matchNumber = group.matchNumber || null;
    match.scheduledAt = group.scheduledAt;
    match.status = "scheduled";
    match.players = group.players;

    match.boardSelection = {
      selectedBoards: {},
      playerBoards: {}
    };

    match.drawnNumbers = [];
    if (!validNumberPool || match.numberPool.length !== TOTAL_NUMBERS) {
      match.numberPool = generateNumberPool();
    }

    match.remainingNumbers = TOTAL_NUMBERS;
    match.lastCalledNumber = null;
    match.winner = null;
    match.createdAt = match.createdAt || Date.now();

    delete match.selectionStartedAt;
    delete match.selectionEndsAt;
    delete match.boardsLockedAt;
    delete match.startedAt;
    delete match.completedAt;

    createdOrRepaired = true;
    return match;
  });

  if (!result.snapshot.exists()) {
    throw new Error("Unable to create match.");
  }

  const savedMatch = result.snapshot.val();

  if (
    !savedMatch ||
    !savedMatch.matchId ||
    !Array.isArray(savedMatch.players) ||
    !savedMatch.scheduledAt ||
    !["scheduled", "board_selection", "in_progress", "completed"].includes(savedMatch.status)
  ) {
    throw new Error("Existing match record is incomplete or has an invalid status.");
  }

  if (createdOrRepaired) {
    console.log(
      "Match initialized or repaired: " +
      (group.roundLabel || ("Group " + group.groupNumber))
    );
  }

  return savedMatch;
}

// =====================================
// OPEN BOARD SELECTION
// =====================================

async function openBoardSelection(tournamentDate, matchId) {
  const matchRef = getMatchRef(tournamentDate, matchId);
  const before = await matchRef.once("value");
  if (!before.exists()) throw new Error("Match record is missing before board selection.");

  // The Admin SDK transaction callback can initially receive null from its
  // local transaction cache even after the preceding server read found data.
  // Use that read as the initial candidate. RTDB's transaction hash check
  // will retry with the current server value if the record changed meanwhile.
  const previouslyReadMatch = before.val();
  if (!previouslyReadMatch || previouslyReadMatch.matchId !== matchId) {
    throw new Error("Match record is invalid before board selection.");
  }

  let rejectionReason = null;
  const result = await matchRef.transaction(currentMatch => {
    rejectionReason = null;

    const match = currentMatch || previouslyReadMatch;
    if (!match || match.matchId !== matchId) {
      rejectionReason = "match_missing_or_invalid";
      return;
    }

    // Do not reset or replace a match that another scheduler already opened.
    if (match.status !== "scheduled") {
      rejectionReason = "status_" + String(match.status || "unknown");
      return;
    }

    const scheduledTime = new Date(match.scheduledAt).getTime();
    if (!Number.isFinite(scheduledTime)) {
      rejectionReason = "invalid_scheduledAt";
      return;
    }
    if (Date.now() < scheduledTime) {
      rejectionReason = "not_due_yet";
      return;
    }

    match.status = "board_selection";
    match.selectionStartedAt = Date.now();
    match.selectionEndsAt = match.selectionStartedAt + BOARD_SELECTION_MS;
    match.boardSelection = match.boardSelection || {
      selectedBoards: {}, playerBoards: {}
    };
    return match;
  });

  const saved = result.snapshot && result.snapshot.val();
  if (saved && ["board_selection", "in_progress", "completed"].includes(saved.status)) {
    if (result.committed) {
      await syncTournamentStatusSafely(tournamentDate, matchId, saved.status);
      console.log("Board selection opened: " + matchId);
    }
    return true;
  }
  if (!result.committed && rejectionReason !== "not_due_yet") {
    console.error("Board selection transaction aborted:", {
      matchId, reason: rejectionReason || "unknown_abort",
      status: saved && saved.status
    });
  }
  return false;
}

// =====================================
// GET BOARD SELECTION STATE
// =====================================

async function getBoardSelectionState(tournamentDate, matchId, telegramId, opts) {
  telegramId = String(telegramId);

  const match = await readMatchValue(tournamentDate, matchId, opts && opts.cache);

  if (!match) {
    throw new Error("Match not found.");
  }

  if (!isAssignedPlayer(match, telegramId)) {
    throw new Error("Player is not assigned to this match.");
  }

  const selection = match.boardSelection || {};
  const selectedBoards = selection.selectedBoards || {};
  const playerBoards = selection.playerBoards || {};

  const selectedBoardNumber = playerBoards[telegramId] || null;

  const availableBoards = [];

  for (let number = 1; number <= TOTAL_BOARDS; number++) {
    const owner = selectedBoards[String(number)];

    availableBoards.push({
      boardNumber: number,
      available: !owner || String(owner) === telegramId
    });
  }

  return {
    matchId,
    status: match.status,
    selectionStartedAt: match.selectionStartedAt || null,
    selectionEndsAt: match.selectionEndsAt || null,
    selectedBoardNumber,
    availableBoards
  };
}

// =====================================
// SELECT BOARD - ATOMIC RESERVATION
// =====================================


async function selectBoard(
  tournamentDate,
  matchId,
  telegramId,
  boardNumber
) {
  telegramId = String(telegramId);
  boardNumber = Number(boardNumber);

  if (
    !Number.isInteger(boardNumber) ||
    boardNumber < 1 ||
    boardNumber > TOTAL_BOARDS
  ) {
    throw new Error("Invalid board number.");
  }

  await initializeCatalog();

  const matchRef = getMatchRef(tournamentDate, matchId);
  const before = await matchRef.once("value");
  if (!before.exists()) throw new Error("Match not found.");

  // The Admin SDK can initially pass null to a transaction callback even
  // after the preceding server read confirmed that this match exists.
  // Use the confirmed read as the initial candidate; RTDB retries the
  // transaction with the current server value if the record has changed.
  const previouslyReadMatch = before.val();
  if (!previouslyReadMatch || previouslyReadMatch.matchId !== matchId) {
    throw new Error("Match record is invalid.");
  }

  let rejectionReason = null;

  const result = await matchRef.transaction(currentMatch => {
    rejectionReason = null;

    const match = currentMatch || previouslyReadMatch;

    if (!match || match.matchId !== matchId) {
      rejectionReason = "Match not found.";
      return;
    }

    if (match.status !== "board_selection") {
      rejectionReason = "Board selection is not open.";
      return;
    }

    if (Date.now() >= Number(match.selectionEndsAt)) {
      rejectionReason = "Board selection has closed.";
      return;
    }

    if (!isAssignedPlayer(match, telegramId)) {
      rejectionReason = "Player is not assigned to this match.";
      return;
    }

    match.boardSelection = match.boardSelection || {
      selectedBoards: {},
      playerBoards: {}
    };

    const selection = match.boardSelection;

    selection.selectedBoards = selection.selectedBoards || {};
    selection.playerBoards = selection.playerBoards || {};

    const boardKey = String(boardNumber);
    const previousBoard = selection.playerBoards[telegramId];

    // Selecting the same board again changes nothing.
    if (Number(previousBoard) === boardNumber) {
      return match;
    }

    // Check the new board before releasing the old one.
    const existingOwner = selection.selectedBoards[boardKey];

    if (existingOwner && String(existingOwner) !== telegramId) {
      rejectionReason = "This board has already been selected.";
      return;
    }

    // Release the player's previous board.
    if (previousBoard) {
      const previousKey = String(previousBoard);

      if (
        String(selection.selectedBoards[previousKey]) === telegramId
      ) {
        delete selection.selectedBoards[previousKey];
      }
    }

    // Reserve the new board.
    selection.selectedBoards[boardKey] = telegramId;
    selection.playerBoards[telegramId] = boardNumber;

    return match;
  });

  const finalMatch = result.snapshot && result.snapshot.val();
  if (!result.committed &&
      Number(finalMatch?.boardSelection?.playerBoards?.[telegramId]) !== boardNumber) {
    throw new Error(
      rejectionReason || "Board selection failed. Try again."
    );
  }

  console.log(
    `Player ${telegramId} selected board ${boardNumber} in ${matchId}`
  );

  return {
    success: true,
    boardNumber
  };
}


// =====================================
// GET PLAYER'S PERMANENT BOARD
// =====================================

async function getPlayerCard(tournamentDate, matchId, telegramId, opts) {
  telegramId = String(telegramId);

  const match = await readMatchValue(tournamentDate, matchId, opts && opts.cache);

  if (!match) {
    throw new Error("Match not found.");
  }

  if (!isAssignedPlayer(match, telegramId)) {
    throw new Error("Player is not assigned to this match.");
  }

  const boardNumber =
    match.boardSelection?.playerBoards?.[telegramId];

  if (!boardNumber) {
    throw new Error("You have not selected a board.");
  }

  const permanentBoard = await getPermanentBoard(boardNumber);

  const marksSnapshot = await db.ref(
    `tournaments/${tournamentDate}/playerMarks/${matchId}/${telegramId}`
  ).once("value");
  const savedMarks = {
    ...(match.playerMarks?.[telegramId] || {}),
    ...(marksSnapshot.val() || {})
  };

  return {
    boardNumber: permanentBoard.boardNumber,
    card: permanentBoard.card,
    markedNumbers: Object.keys(savedMarks)
      .filter(number => savedMarks[number] === true)
      .map(Number)
  };
}

// Save only marks that belong to this player's board and have already been called.
async function setPlayerMark(tournamentDate, matchId, telegramId, number, marked) {
  telegramId = String(telegramId);
  number = Number(number);
  if (!Number.isInteger(number) || number < 1 || number > TOTAL_NUMBERS) {
    throw new Error("Invalid Bingo number.");
  }

  const matchRef = getMatchRef(tournamentDate, matchId);
  const before = await matchRef.once("value");
  const match = before.val();
  if (!match || match.status !== "in_progress") {
    throw new Error("The match is not active.");
  }
  if (!isAssignedPlayer(match, telegramId)) {
    throw new Error("Player is not assigned to this match.");
  }
  const boardNumber = match.boardSelection?.playerBoards?.[telegramId];
  if (!boardNumber) throw new Error("Player has not selected a board.");
  const board = await getPermanentBoard(boardNumber);
  const belongsToBoard = COLUMNS.some(letter =>
    (board.card[letter] || []).some(value => Number(value) === number)
  );
  if (!belongsToBoard) throw new Error("That number is not on your board.");

  // Keep frequent player-mark writes outside the shared match record.
  // This prevents them from contending with the atomic number-draw transaction.
  const marksRef = db.ref(
    `tournaments/${tournamentDate}/playerMarks/${matchId}/${telegramId}`
  );
  const result = await marksRef.transaction(currentMarks => {
    const playerMarks = currentMarks || {};
    if (marked) playerMarks[number] = true;
    else delete playerMarks[number];
    return playerMarks;
  });

  if (!result.committed) throw new Error("Could not save your mark.");
  const savedMarks = result.snapshot.val() || {};
  return Object.keys(savedMarks)
    .filter(key => savedMarks[key] === true)
    .map(Number);
}

// =====================================
// START MATCH AFTER SELECTION CLOSES
// =====================================


async function startMatch(tournamentDate, matchId) {
  const matchRef = getMatchRef(tournamentDate, matchId);
  const before = await matchRef.once("value");
  if (!before.exists()) throw new Error("Match not found.");

  // Use the confirmed server read if the Admin SDK initially supplies null
  // to the transaction callback. RTDB still validates the transaction
  // against the server value and retries if the match changed meanwhile.
  const previouslyReadMatch = before.val();
  if (!previouslyReadMatch || previouslyReadMatch.matchId !== matchId) {
    throw new Error("Match record is invalid.");
  }

  let rejectionReason = null;

  const result = await matchRef.transaction(currentMatch => {
    rejectionReason = null;

    const match = currentMatch || previouslyReadMatch;

    if (!match || match.matchId !== matchId) {
      rejectionReason = "Match not found.";
      return;
    }

    // Another scheduler instance may already have started this match.
    // Treat an already-started or completed match as a successful no-op.
    if (match.status === "in_progress" || match.status === "completed") {
      return match;
    }

    if (match.status !== "board_selection") {
      rejectionReason = "Match is not in board selection.";
      return;
    }

    const selectionEndsAt = Number(match.selectionEndsAt);

    if (
      !Number.isFinite(selectionEndsAt) ||
      Date.now() < selectionEndsAt
    ) {
      rejectionReason = "Board selection time has not expired.";
      return;
    }

    const players = Array.isArray(match.players)
      ? match.players
      : [];

    if (players.length > TOTAL_BOARDS) {
      rejectionReason = "There are more players than available boards.";
      return;
    }

    const selection = match.boardSelection || {};

    const oldPlayerBoards = selection.playerBoards || {};
    const selectedBoards = {};
    const playerBoards = {};
    const usedBoards = new Set();

    // Keep valid boards already selected by assigned players.
    for (const player of players) {
      const telegramId = String(player.telegramId);
      const boardNumber = Number(oldPlayerBoards[telegramId]);

      if (
        Number.isInteger(boardNumber) &&
        boardNumber >= 1 &&
        boardNumber <= TOTAL_BOARDS &&
        !usedBoards.has(boardNumber)
      ) {
        usedBoards.add(boardNumber);
        selectedBoards[String(boardNumber)] = telegramId;
        playerBoards[telegramId] = boardNumber;
      }
    }

    // Find boards that are still available.
    const availableBoards = [];

    for (let number = 1; number <= TOTAL_BOARDS; number++) {
      if (!usedBoards.has(number)) {
        availableBoards.push(number);
      }
    }

    // Automatically assign random boards to players
    // who did not select one.
    for (const player of players) {
      const telegramId = String(player.telegramId);

      if (playerBoards[telegramId]) {
        continue;
      }

      if (availableBoards.length === 0) {
        rejectionReason = "No available boards remain.";
        return;
      }

      const randomIndex = require("crypto").randomInt(
        availableBoards.length
      );

      const boardNumber = availableBoards.splice(
        randomIndex,
        1
      )[0];

      playerBoards[telegramId] = boardNumber;
      selectedBoards[String(boardNumber)] = telegramId;
    }

    // Lock all board assignments and start the match.
    match.boardSelection = {
      selectedBoards,
      playerBoards
    };

    match.boardsLockedAt = Date.now();
    match.status = "in_progress";
    match.startedAt = Date.now();

    return match;
  });

  const finalMatch = result.snapshot && result.snapshot.val();
  if (!result.committed &&
      !["in_progress", "completed"].includes(finalMatch?.status)) {
    throw new Error(
      rejectionReason || "Unable to start match."
    );
  }

  if (result.committed) {
    await syncTournamentStatusSafely(tournamentDate, matchId, finalMatch.status);
  }
  console.log(`Match started: ${matchId}`);

  return true;
}


// =====================================
// CALL NEXT NUMBER
// =====================================

async function callNextNumber(tournamentDate, matchId) {
  const matchRef = getMatchRef(tournamentDate, matchId);
  const before = await matchRef.once("value");
  if (!before.exists()) throw new Error("Match not found.");

  // Use the confirmed server read if the Admin SDK initially supplies null
  // to the transaction callback. RTDB still validates the transaction
  // against the server value and retries if the match changed meanwhile.
  const previouslyReadMatch = before.val();
  if (!previouslyReadMatch || previouslyReadMatch.matchId !== matchId) {
    throw new Error("Match record is invalid.");
  }

  let drawnNumber = null;
  let rejectionReason = null;

  // Draw, remove, record, and update the count in one atomic transaction.
  // This prevents concurrent scheduler instances from losing or duplicating draws.
  const result = await matchRef.transaction(currentMatch => {
    drawnNumber = null;
    rejectionReason = null;

    const match = currentMatch || previouslyReadMatch;

    if (!match || match.matchId !== matchId || match.status !== "in_progress") {
      rejectionReason = "Match is not active.";
      return;
    }

    if (match.winner) {
      rejectionReason = "Match already has a winner.";
      return;
    }

    const lastCalledAt = Number(match.lastCalledNumber?.calledAt || 0);
    if (lastCalledAt > 0 && Date.now() - lastCalledAt < DRAW_INTERVAL_MS) {
      rejectionReason = "Draw interval has not elapsed.";
      return;
    }

    if (!Array.isArray(match.numberPool) || match.numberPool.length === 0) {
      rejectionReason = "No more numbers available.";
      return;
    }

    drawnNumber = match.numberPool[0];
    match.numberPool = match.numberPool.slice(1);

    const calledNumber = {
      number: drawnNumber,
      letter: getLetter(drawnNumber),
      calledAt: Date.now()
    };

    match.drawnNumbers = Array.isArray(match.drawnNumbers)
      ? match.drawnNumbers
      : [];

    if (match.drawnNumbers.includes(drawnNumber)) {
      drawnNumber = null;
      rejectionReason = "Number was already drawn.";
      return;
    }

    match.drawnNumbers.push(drawnNumber);
    match.lastCalledNumber = calledNumber;
    match.remainingNumbers = match.numberPool.length;

    return match;
  });

  if (!result.committed || drawnNumber === null) {
    if (rejectionReason === "Draw interval has not elapsed.") return null;
    throw new Error(rejectionReason || "Unable to draw the next number.");
  }

  return result.snapshot.val().lastCalledNumber;
}

// =====================================
// WINNING PATTERN VALIDATION
// =====================================

function hasWinningPattern(card, calledNumbers) {
  const called = new Set(calledNumbers);

  function marked(letter, index) {
    const number = card[letter][index];
    return number === 0 || called.has(number);
  }

  // Horizontal rows
  for (let row = 0; row < 5; row++) {
    if (COLUMNS.every(letter => marked(letter, row))) {
      return true;
    }
  }

  // Vertical columns
  for (const letter of COLUMNS) {
    if (card[letter].every(
      number => number === 0 || called.has(number)
    )) {
      return true;
    }
  }

  // Diagonals
  const diagonalOne = COLUMNS.every(
    (letter, index) => marked(letter, index)
  );

  const diagonalTwo = COLUMNS.every(
    (letter, index) => marked(letter, 4 - index)
  );

  if (diagonalOne || diagonalTwo) {
    return true;
  }

  // Four corners
  const corners = [
    card.B[0],
    card.O[0],
    card.B[4],
    card.O[4]
  ];

  return corners.every(
    number => number === 0 || called.has(number)
  );
}

// Return every completed pattern separately. Four corners is one pattern.
function getWinningPatterns(card, calledNumbers) {
  const called = new Set(calledNumbers);
  const marked = (letter, index) => {
    const number = card[letter][index];
    return number === 0 || called.has(number);
  };
  const patterns = [];

  for (let row = 0; row < 5; row++) {
    if (COLUMNS.every(letter => marked(letter, row))) {
      patterns.push("row_" + row);
    }
  }
  for (const letter of COLUMNS) {
    if (card[letter].every(number => number === 0 || called.has(number))) {
      patterns.push("column_" + letter);
    }
  }
  if (COLUMNS.every((letter, index) => marked(letter, index))) {
    patterns.push("diagonal_main");
  }
  if (COLUMNS.every((letter, index) => marked(letter, 4 - index))) {
    patterns.push("diagonal_reverse");
  }
  const corners = [card.B[0], card.O[0], card.B[4], card.O[4]];
  if (corners.every(number => number === 0 || called.has(number))) {
    patterns.push("four_corners");
  }
  return patterns;
}

// Load every participant's permanent board and current registered display name.
// Both automatic simulator wins and manual Bingo claims use this same source.
async function getWinnerBoardEntries(match) {
  const players = Array.isArray(match.players) ? match.players : [];
  const boardEntries = [];

  for (const player of players) {
    if (!player || player.telegramId == null) continue;
    const playerId = String(player.telegramId);
    const boardNumber = match.boardSelection?.playerBoards?.[playerId];
    if (!boardNumber) continue;

    const permanentBoard = await getPermanentBoard(boardNumber);
    boardEntries.push({
      playerId,
      isSimulator: player.isSimulator === true,
      card: permanentBoard.card,
      boardNumber: Number(boardNumber),
      displayName: await getCachedPlayerDisplayName(player)
    });
  }

  return boardEntries;
}

// Keep the persisted winner record identical for every way a match can end.
function buildWinnerRecord(entry, claimedAt) {
  return {
    telegramId: entry.playerId,
    displayName: entry.displayName,
    boardNumber: entry.boardNumber,
    card: entry.card,
    claimedAt
  };
}

function completeMatchWithWinner(match, entry, claimedAt, reason) {
  match.winner = buildWinnerRecord(entry, claimedAt);
  match.status = "completed";
  match.completedAt = claimedAt;
  match.winnerReason = reason;
  return match.winner;
}

// Evaluate all players together after each draw so a same-number tie
// cannot be awarded to whichever player happens to be checked first.
async function evaluateMatchWinner(tournamentDate, matchId) {
  const matchRef = getMatchRef(tournamentDate, matchId);
  const before = await matchRef.once("value");
  const match = before.val();
  if (!match || match.status !== "in_progress" || match.winner) return null;

  const players = Array.isArray(match.players) ? match.players : [];
  const boardEntries = await getWinnerBoardEntries(match);

  const allPlayerIds = boardEntries.map(entry => entry.playerId);
  const simulatorIds = new Set(
    boardEntries.filter(entry => entry.isSimulator).map(entry => entry.playerId)
  );

  function chooseRandom(ids) {
    if (!ids.length) return null;
    return ids[require("crypto").randomInt(ids.length)];
  }

  const previouslyReadMatch = match;
  let resolvedWinner = null;
  const result = await matchRef.transaction(currentValue => {
    resolvedWinner = null;
    const current = currentValue || previouslyReadMatch;
    if (!current || current.status !== "in_progress" || current.winner) return;

    const calledNumbers = Array.isArray(current.drawnNumbers)
      ? current.drawnNumbers
      : [];
    const patternsByPlayer = {};
    for (const entry of boardEntries) {
      patternsByPlayer[entry.playerId] = getWinningPatterns(
        entry.card,
        calledNumbers
      );
    }

    const activeTieIds = Array.isArray(current.tieBreak?.playerIds)
      ? current.tieBreak.playerIds
          .map(String)
          .filter(id => allPlayerIds.includes(id))
      : [];

    let winnerId = null;
    let winnerReason = null;

    // Final fallback after all 75 numbers: resolve real-player-only matches
    // even when nobody manually claims BINGO.
    const realPlayerIds = players
      .filter(player => player && player.isSimulator !== true)
      .map(player => String(player.telegramId))
      .filter(id => allPlayerIds.includes(id));

    if (calledNumbers.length >= TOTAL_NUMBERS &&
        players.length === 1 &&
        realPlayerIds.length === 1) {
      winnerId = realPlayerIds[0];
      winnerReason = "75_number_single_real_player_fallback";
    } else if (calledNumbers.length >= TOTAL_NUMBERS &&
        players.length === 2 &&
        realPlayerIds.length === 2) {
      winnerId = chooseRandom(realPlayerIds);
      winnerReason = "75_number_random_real_player_fallback";
    }

    if (!winnerId && activeTieIds.length > 0) {
      const secondLinePlayers = activeTieIds.filter(
        id => (patternsByPlayer[id] || []).length >= 2
      );

      // Simulators may be awarded a tie-break automatically. Real players
      // must press BINGO themselves after completing their second line.
      const simulatorSecondLinePlayers = secondLinePlayers.filter(id =>
        simulatorIds.has(id)
      );
      if (simulatorSecondLinePlayers.length > 0) {
        winnerId = chooseRandom(simulatorSecondLinePlayers);
        winnerReason = "simulator_second_line_tiebreak";
      } else if (calledNumbers.length >= TOTAL_NUMBERS) {
        const tiedSimulators = activeTieIds.filter(id => simulatorIds.has(id));
        if (tiedSimulators.length > 0) {
          winnerId = chooseRandom(tiedSimulators);
          winnerReason = "75_number_simulator_tie_fallback";
        }
      }
    } else if (!winnerId) {
      const firstLinePlayers = allPlayerIds.filter(
        id => (patternsByPlayer[id] || []).length >= 1
      );

      if (firstLinePlayers.length > 1) {
        current.tieBreak = {
          playerIds: firstLinePlayers,
          firstLineCompletedAtNumber: Number(current.lastCalledNumber?.number) || null,
          startedAt: Date.now()
        };

        if (calledNumbers.length >= TOTAL_NUMBERS) {
          const tiedSimulators = firstLinePlayers.filter(id => simulatorIds.has(id));
          if (tiedSimulators.length > 0) {
            winnerId = chooseRandom(tiedSimulators);
            winnerReason = "same_draw_simulator_tie_75_number_fallback";
          }
        }
      } else if (firstLinePlayers.length === 1) {
        // Simulators win automatically. Real players must press BINGO.
        if (simulatorIds.has(firstLinePlayers[0])) {
          winnerId = firstLinePlayers[0];
          winnerReason = "simulator_first_line";
        }
      } else if (calledNumbers.length >= TOTAL_NUMBERS) {
        const simulators = allPlayerIds.filter(id => simulatorIds.has(id));
        if (simulators.length > 0) {
          winnerId = chooseRandom(simulators);
          winnerReason = "75_number_simulator_fallback";
        }
      }
    }

    if (!winnerId) return current;

    const claimedAt = Date.now();
    const winnerEntry = boardEntries.find(entry => entry.playerId === winnerId);
    if (!winnerEntry) return current;
    resolvedWinner = completeMatchWithWinner(
      current, winnerEntry, claimedAt, winnerReason
    );
    return current;
  });

  if (!result.committed) return null;
  const savedWinner = resolvedWinner || result.snapshot.val()?.winner || null;
  if (savedWinner) {
    await syncTournamentStatusSafely(tournamentDate, matchId, "completed");
    await triggerTournamentProgressionSafely(tournamentDate);
  }
  return savedWinner;
}

// =====================================
// VERIFY BINGO
// =====================================

async function verifyBingo(
  tournamentDate,
  matchId,
  telegramId
) {
  telegramId = String(telegramId);

  const snapshot = await getMatchRef(
    tournamentDate,
    matchId
  ).once("value");

  const match = snapshot.val();

  if (!match || match.status !== "in_progress") {
    return {
      valid: false,
      reason: "Match is not active."
    };
  }

  if (!isAssignedPlayer(match, telegramId)) {
    return {
      valid: false,
      reason: "Player is not assigned to this match."
    };
  }

  const boardNumber =
    match.boardSelection?.playerBoards?.[telegramId];

  if (!boardNumber) {
    return {
      valid: false,
      reason: "Player did not select a board."
    };
  }

  const permanentBoard = await getPermanentBoard(boardNumber);

  const valid = hasWinningPattern(
    permanentBoard.card,
    match.drawnNumbers || []
  );

  return {
    valid,
    reason: valid
      ? "Valid Bingo."
      : "Winning pattern not completed."
  };
}

// =====================================
// CLAIM WINNER - ONE WINNER LOCK
// =====================================

async function claimWinner(
  tournamentDate,
  matchId,
  telegramId
) {
  telegramId = String(telegramId);

  const matchRef = getMatchRef(tournamentDate, matchId);
  const before = await matchRef.once("value");
  if (!before.exists()) throw new Error("Match not found.");

  const previouslyReadMatch = before.val();
  if (!previouslyReadMatch || previouslyReadMatch.matchId !== matchId) {
    throw new Error("Match record is invalid.");
  }
  if (previouslyReadMatch.status !== "in_progress") {
    throw new Error("Match is not active.");
  }
  if (!isAssignedPlayer(previouslyReadMatch, telegramId)) {
    throw new Error("Player is not assigned to this match.");
  }

  const boardEntries = await getWinnerBoardEntries(previouslyReadMatch);
  const playerIds = boardEntries.map(entry => entry.playerId);

  let rejectionReason = null;
  let resolvedWinner = null;
  const result = await matchRef.transaction(currentMatch => {
    rejectionReason = null;
    resolvedWinner = null;
    const match = currentMatch || previouslyReadMatch;

    if (!match || match.status !== "in_progress") {
      rejectionReason = "Match is not active.";
      return;
    }
    if (match.winner) {
      rejectionReason = "This match already has a winner.";
      return;
    }
    if (!isAssignedPlayer(match, telegramId)) {
      rejectionReason = "Player is not assigned to this match.";
      return;
    }

    const currentBoardNumber =
      match.boardSelection?.playerBoards?.[telegramId];
    const originalBoardNumber =
      previouslyReadMatch.boardSelection?.playerBoards?.[telegramId];
    if (String(currentBoardNumber) !== String(originalBoardNumber)) {
      rejectionReason = "Player board changed during Bingo verification.";
      return;
    }

    const calledNumbers = Array.isArray(match.drawnNumbers)
      ? match.drawnNumbers.map(Number)
      : [];
    const patternsByPlayer = {};
    for (const entry of boardEntries) {
      patternsByPlayer[entry.playerId] = getWinningPatterns(
        entry.card,
        calledNumbers
      );
    }

    let winnerId = null;
    const activeTieIds = Array.isArray(match.tieBreak?.playerIds)
      ? match.tieBreak.playerIds.map(String).filter(id => playerIds.includes(id))
      : [];

    if (activeTieIds.length > 0) {
      const secondLinePlayers = activeTieIds.filter(
        id => (patternsByPlayer[id] || []).length >= 2
      );
      if (secondLinePlayers.length === 0) {
        rejectionReason = "The tie-break is active. A tied player must complete a second winning line.";
        return;
      }
      if (!secondLinePlayers.includes(telegramId)) {
        rejectionReason = "Your board has not completed the second winning line.";
        return;
      }
      // A real player can only win by personally claiming their own board.
      winnerId = telegramId;
    } else {
      const firstLinePlayers = playerIds.filter(
        id => (patternsByPlayer[id] || []).length >= 1
      );
      if (firstLinePlayers.length > 1) {
        match.tieBreak = {
          playerIds: firstLinePlayers,
          firstLineCompletedAtNumber: Number(match.lastCalledNumber?.number) || null,
          startedAt: Date.now()
        };
        rejectionReason = "A same-draw tie was detected. The tied players must continue for a second winning line.";
        return match;
      }
      if (firstLinePlayers.length !== 1 || firstLinePlayers[0] !== telegramId) {
        rejectionReason = "Your board does not have a completed winning pattern yet.";
        return;
      }
      // The claimant is the only player with a completed first line.
      winnerId = firstLinePlayers[0];
    }

    const winnerEntry = boardEntries.find(entry => entry.playerId === winnerId);
    if (!winnerEntry) {
      rejectionReason = "Winner board information is unavailable.";
      return;
    }
    const claimedAt = Date.now();
    resolvedWinner = completeMatchWithWinner(
      match,
      winnerEntry,
      claimedAt,
      activeTieIds.length > 0 ? "second_line_tiebreak" : "first_line_claim"
    );
    return match;
  });

  if (!result.committed) {
    throw new Error(rejectionReason || "This match already has a winner.");
  }
  if (!resolvedWinner) {
    throw new Error(rejectionReason || "BINGO could not be confirmed.");
  }

  await syncTournamentStatusSafely(tournamentDate, matchId, "completed");
  await triggerTournamentProgressionSafely(tournamentDate);
  console.log(
    `Winner confirmed: ${resolvedWinner.telegramId} - Match ${matchId}`
  );
  return resolvedWinner;
}

// Apply match statistics idempotently. The scheduler retries this for
// completed matches so a process restart cannot permanently lose the update.
async function syncMatchStats(tournamentDate, matchId) {
  const snapshot = await getMatchRef(tournamentDate, matchId).once("value");
  const match = snapshot.val();
  if (!match || match.status !== "completed" || !match.winner ||
      !Array.isArray(match.players)) return false;

  const winnerId = String(match.winner.telegramId);
  let allSynced = true;

  for (const participant of match.players) {
    const playerId = String(participant.telegramId || "");
    if (!playerId) {
      allSynced = false;
      continue;
    }

    const accountPath = participant.isSimulator === true
      ? "simulators/" + playerId
      : "players/" + playerId;
    const accountRef = db.ref(accountPath);
    const beforeAccount = await accountRef.once("value");
    if (!beforeAccount.exists()) {
      console.error("Match statistics account missing:", playerId, accountPath);
      allSynced = false;
      continue;
    }

    // Avoid another transaction when this match was already recorded.
    const existingAccount = beforeAccount.val();
    if (existingAccount?.matchResults?.[matchId]) {
      continue;
    }

    const result = await accountRef.transaction(account => {
      // Use the account confirmed by the read above if the transaction
      // callback initially receives null. RTDB validates against the
      // server value and retries if the account changed in the meantime.
      const currentAccount = account || existingAccount;
      if (!currentAccount) return;

      currentAccount.matchResults = currentAccount.matchResults || {};
      if (currentAccount.matchResults[matchId]) return currentAccount;

      const won = playerId === winnerId;
      currentAccount.gamesPlayed = Number(currentAccount.gamesPlayed || 0) + 1;
      if (won) currentAccount.gamesWon = Number(currentAccount.gamesWon || 0) + 1;
      currentAccount.matchResults[matchId] = {
        tournamentDate,
        matchId,
        result: won ? "won" : "played",
        completedAt: Number(match.completedAt || match.winner.claimedAt || Date.now())
      };
      return currentAccount;
    });

    // Confirm the idempotency marker and report whether Firebase committed.
    const savedAccount = result.snapshot && result.snapshot.val();
    if (!savedAccount?.matchResults?.[matchId]) {
      allSynced = false;
      console.error("Match statistics transaction not confirmed:", {
        playerId,
        matchId,
        committed: result.committed,
        snapshotExists: Boolean(savedAccount)
      });
    }
  }

  return allSynced;
}

// =====================================
// GET PUBLIC MATCH STATE
// =====================================

async function getMatchState(tournamentDate, matchId, opts) {
  const match = await readMatchValue(tournamentDate, matchId, opts && opts.cache);

  if (!match) return null;

  return {
    matchId: match.matchId,
    tournamentDate: match.tournamentDate,
    groupNumber: match.groupNumber,
    roundKey: match.roundKey || null,
    roundLabel: match.roundLabel || (match.groupNumber ? "GROUP " + match.groupNumber : null),
    matchNumber: match.matchNumber || null,
    scheduledAt: match.scheduledAt,
    status: match.status,

    selectionStartedAt: match.selectionStartedAt || null,
    selectionEndsAt: match.selectionEndsAt || null,

    players: match.players,

    selectedBoardCount: Object.keys(
      match.boardSelection?.selectedBoards || {}
    ).length,

    drawnNumbers: match.drawnNumbers || [],
    lastCalledNumber: match.lastCalledNumber || null,
    remainingNumbers: match.remainingNumbers ?? TOTAL_NUMBERS,

    winner: match.winner || null
  };
}

// =====================================
// EXPORTS
// =====================================

module.exports = {
  DRAW_INTERVAL_MS,
  BOARD_SELECTION_MS,

  createMatch,
  openBoardSelection,
  getBoardSelectionState,
  selectBoard,
  getPlayerCard,
  setPlayerMark,

  startMatch,
  callNextNumber,

  hasWinningPattern,
  verifyBingo,
  claimWinner,
  evaluateMatchWinner,
  syncMatchStats,

  getMatchState
};

for (const name of ["createMatch","selectBoard","openBoardSelection","startMatch","callNextNumber","evaluateMatchWinner","claimWinner","setPlayerMark"]) {
  const original = module.exports[name];
  module.exports[name] = async (...args) => {
    try { return await original(...args); } finally { matchReadCache.delete(args[0] + "_" + args[1]); }
  };
}
module.exports.getPermanentBoard = getPermanentBoard;
module.exports.readMatchValue = readMatchValue;
module.exports.clearMatchReadCache = () => matchReadCache.clear();
