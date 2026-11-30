const crypto = require("crypto");
const { getDatabase } = require("../../config/firebase");
const { getBoard } = require("../bingo/boardCatalog");
const { matchPath } = require("../tournament/paths");

const DRAW_INTERVAL_MS = 4000;

function isWinningLine(cells, called) {
  return cells.every(value => value === 0 || called.has(value));
}

function findWinningPattern(board, calledNumbers) {
  const called = new Set(calledNumbers);
  const rows = board.rows;

  for (let row = 0; row < 5; row += 1) {
    if (isWinningLine(rows[row], called)) return "row_" + (row + 1);
  }

  for (let column = 0; column < 5; column += 1) {
    const cells = rows.map(row => row[column]);
    if (isWinningLine(cells, called)) return "column_" + (column + 1);
  }

  const mainDiagonal = rows.map((row, index) => row[index]);
  if (isWinningLine(mainDiagonal, called)) return "diagonal_main";

  const reverseDiagonal = rows.map((row, index) => row[4 - index]);
  if (isWinningLine(reverseDiagonal, called)) return "diagonal_reverse";

  const corners = [rows[0][0], rows[0][4], rows[4][0], rows[4][4]];
  if (isWinningLine(corners, called)) return "four_corners";

  return null;
}

function markedBoardNumbers(board, calledNumbers) {
  const called = new Set(calledNumbers);
  const marked = [];
  for (const row of board.rows) {
    for (const value of row) {
      if (value === 0 || called.has(value)) marked.push(value);
    }
  }
  return marked;
}

function validateMatchState(match) {
  if (!Array.isArray(match.calledNumbers)) return "invalid_called_numbers";
  if (match.calledNumbers.length > 75) return "too_many_called_numbers";

  const called = new Set();
  for (const number of match.calledNumbers) {
    if (!Number.isInteger(number) || number < 1 || number > 75 || called.has(number)) {
      return "invalid_called_numbers";
    }
    called.add(number);
  }

  const players = match.players || {};
  const playerBoards = match.playerBoards || {};
  const boardSelections = match.boardSelections || {};
  const usedBoards = new Set();

  for (const [playerId, rawBoardNumber] of Object.entries(playerBoards)) {
    const boardNumber = Number(rawBoardNumber);
    if (!players[playerId] || !Number.isInteger(boardNumber) ||
        boardNumber < 1 || boardNumber > 100 ||
        !getBoard(boardNumber) ||
        boardSelections[String(boardNumber)] !== playerId ||
        usedBoards.has(boardNumber)) {
      return "invalid_player_board";
    }
    usedBoards.add(boardNumber);
  }

  if (usedBoards.size === 0) return "no_selected_boards";
  return null;
}

async function drawNextNumber(tournamentDate, matchId, now = Date.now()) {
  const ref = getDatabase().ref(matchPath(tournamentDate, matchId));
  let outcome = "not_due";

  const result = await ref.transaction(match => {
    outcome = "not_due";
    if (!match || match.status !== "in_progress") return;
    if (Number(match.nextDrawAt || 0) > now) return match;

    const invalidState = validateMatchState(match);
    if (invalidState) {
      match.status = "cancelled";
      match.gameFinishedAt = now;
      match.cancelReason = invalidState;
      match.nextDrawAt = null;
      outcome = "cancelled_invalid_state";
      return match;
    }

    const calledNumbers = match.calledNumbers.slice();
    if (calledNumbers.length >= 75) {
      match.status = "completed";
      match.gameFinishedAt = now;
      match.cancelReason = "all_numbers_called_without_winner";
      match.nextDrawAt = null;
      outcome = "completed_without_winner";
      return match;
    }

    const calledSet = new Set(calledNumbers);
    const remaining = [];
    for (let number = 1; number <= 75; number += 1) {
      if (!calledSet.has(number)) remaining.push(number);
    }

    const drawnNumber = remaining[crypto.randomInt(remaining.length)];
    calledNumbers.push(drawnNumber);
    match.calledNumbers = calledNumbers;
    match.lastCalledNumber = drawnNumber;
    match.lastNumberCalledAt = now;

    const playerBoards = match.playerBoards || {};
    const players = match.players || {};
    match.markedNumbers = match.markedNumbers || {};

    const winners = [];
    for (const [playerId, rawBoardNumber] of Object.entries(playerBoards)) {
      const boardNumber = Number(rawBoardNumber);
      const board = getBoard(boardNumber);
      if (!board || !players[playerId]) continue;

      match.markedNumbers[playerId] = markedBoardNumbers(board, calledNumbers);
      const pattern = findWinningPattern(board, calledNumbers);
      if (pattern) {
        winners.push({
          playerId,
          displayName: players[playerId].displayName || "Player",
          boardNumber,
          winningPattern: pattern
        });
      }
    }

    if (winners.length > 0) {
      const winningPlayer = winners[crypto.randomInt(winners.length)];
      match.status = "completed";
      match.winner = {
        ...winningPlayer,
        calledNumber: drawnNumber,
        wonAt: now
      };
      match.gameFinishedAt = now;
      match.nextDrawAt = null;
      outcome = "winner";
      return match;
    }

    match.nextDrawAt = now + DRAW_INTERVAL_MS;
    outcome = "number_called";
    return match;
  });

  const match = result.snapshot.val();
  if (!result.committed && outcome === "not_due" && match &&
      match.status === "in_progress" && Number(match.nextDrawAt || 0) <= now) {
    return { success: false, outcome: "transaction_not_committed", match };
  }

  return {
    success: true,
    outcome,
    lastCalledNumber: match && match.lastCalledNumber || null,
    winner: match && match.winner || null,
    match
  };
}

module.exports = {
  DRAW_INTERVAL_MS,
  findWinningPattern,
  markedBoardNumbers,
  validateMatchState,
  drawNextNumber
};
