const test = require("node:test");
const assert = require("node:assert/strict");

const { BOARDS, getBoard } = require("../src/domain/bingo/boardCatalog");
const {
  findWinningPattern,
  markedBoardNumbers,
  validateMatchState
} = require("../src/domain/matches/bingoEngine");

function sampleBoard() {
  return {
    rows: [
      [1, 16, 31, 46, 61],
      [2, 17, 32, 47, 62],
      [3, 18, 0, 48, 63],
      [4, 19, 34, 49, 64],
      [5, 20, 35, 50, 65]
    ]
  };
}

function calledExcept(values) {
  return values.filter(value => value !== 0);
}

test("catalog contains 100 permanent valid 5x5 boards", () => {
  assert.equal(BOARDS.length, 100);

  for (let index = 0; index < BOARDS.length; index += 1) {
    const board = getBoard(index + 1);
    assert.ok(board);
    assert.equal(board.boardNumber, index + 1);
    assert.equal(board.rows.length, 5);

    for (const row of board.rows) {
      assert.equal(row.length, 5);
    }

    assert.equal(board.rows[2][2], 0);

    const values = board.rows.flat().filter(value => value !== 0);
    assert.equal(values.length, 24);
    assert.equal(new Set(values).size, 24);

    for (let column = 0; column < 5; column += 1) {
      const columnValues = board.rows.map(row => row[column]).filter(value => value !== 0);
      const min = column * 15 + 1;
      const max = min + 14;
      assert.ok(columnValues.every(value => value >= min && value <= max));
    }
  }
});

test("board layouts are stable and invalid board numbers are rejected", () => {
  assert.deepEqual(getBoard(1), getBoard(1));
  assert.equal(getBoard(0), null);
  assert.equal(getBoard(101), null);
  assert.equal(getBoard(1.5), null);
});

test("detects each of the five horizontal rows", () => {
  const board = sampleBoard();
  for (let row = 0; row < 5; row += 1) {
    const values = calledExcept(board.rows[row]);
    assert.equal(findWinningPattern(board, values), "row_" + (row + 1));
  }
});

test("detects each of the five vertical columns", () => {
  const board = sampleBoard();
  for (let column = 0; column < 5; column += 1) {
    const values = board.rows.map(row => row[column]);
    assert.equal(findWinningPattern(board, calledExcept(values)), "column_" + (column + 1));
  }
});

test("detects both diagonals", () => {
  const board = sampleBoard();
  const main = board.rows.map((row, index) => row[index]);
  const reverse = board.rows.map((row, index) => row[4 - index]);

  assert.equal(findWinningPattern(board, calledExcept(main)), "diagonal_main");
  assert.equal(findWinningPattern(board, calledExcept(reverse)), "diagonal_reverse");
});

test("detects four corners", () => {
  const board = sampleBoard();
  const corners = [board.rows[0][0], board.rows[0][4], board.rows[4][0], board.rows[4][4]];
  assert.equal(findWinningPattern(board, corners), "four_corners");
});

test("FREE cell is marked even before any number is called", () => {
  const board = sampleBoard();
  assert.deepEqual(markedBoardNumbers(board, []), [0]);
  assert.deepEqual(markedBoardNumbers(board, [1, 18, 65]), [0, 1, 18, 65]);
});

test("valid match state requires consistent unique selected boards", () => {
  const match = {
    calledNumbers: [7, 18, 42],
    players: { playerA: { displayName: "A" } },
    playerBoards: { playerA: 1 },
    boardSelections: { "1": "playerA" }
  };
  assert.equal(validateMatchState(match), null);
});

test("rejects repeated, out-of-range, and non-integer called numbers", () => {
  const base = {
    players: { playerA: {} },
    playerBoards: { playerA: 1 },
    boardSelections: { "1": "playerA" }
  };

  assert.equal(validateMatchState({ ...base, calledNumbers: [4, 4] }), "invalid_called_numbers");
  assert.equal(validateMatchState({ ...base, calledNumbers: [76] }), "invalid_called_numbers");
  assert.equal(validateMatchState({ ...base, calledNumbers: [2.5] }), "invalid_called_numbers");
  assert.equal(validateMatchState({ ...base, calledNumbers: "4,5" }), "invalid_called_numbers");
});

test("rejects board assignments that are missing, duplicated, or inconsistent", () => {
  const players = { playerA: {}, playerB: {} };

  assert.equal(validateMatchState({
    calledNumbers: [],
    players,
    playerBoards: { playerA: 1 },
    boardSelections: {}
  }), "invalid_player_board");

  assert.equal(validateMatchState({
    calledNumbers: [],
    players,
    playerBoards: { playerA: 1, playerB: 1 },
    boardSelections: { "1": "playerB" }
  }), "invalid_player_board");

  assert.equal(validateMatchState({
    calledNumbers: [],
    players,
    playerBoards: { playerA: 101 },
    boardSelections: { "101": "playerA" }
  }), "invalid_player_board");
});

test("rejects a match with no selected boards", () => {
  assert.equal(validateMatchState({
    calledNumbers: [],
    players: {},
    playerBoards: {},
    boardSelections: {}
  }), "no_selected_boards");
});
