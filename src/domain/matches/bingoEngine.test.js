const test = require("node:test");
const assert = require("node:assert/strict");
const {
  findWinningPattern,
  markedBoardNumbers,
  validateMatchState
} = require("./bingoEngine");
const { getBoard } = require("../bingo/boardCatalog");

const board = {
  rows: [
    [1, 16, 31, 46, 61],
    [2, 17, 32, 47, 62],
    [3, 18, 0, 48, 63],
    [4, 19, 34, 49, 64],
    [5, 20, 35, 50, 65]
  ]
};

test("detects all supported winning patterns", () => {
  assert.equal(findWinningPattern(board, [1, 16, 31, 46, 61]), "row_1");
  assert.equal(findWinningPattern(board, [1, 2, 3, 4, 5]), "column_1");
  assert.equal(findWinningPattern(board, [1, 17, 49, 65]), "diagonal_main");
  assert.equal(findWinningPattern(board, [61, 47, 19, 5]), "diagonal_reverse");
  assert.equal(findWinningPattern(board, [1, 61, 5, 65]), "four_corners");
});

test("FREE is marked automatically and called cells are marked", () => {
  assert.deepEqual(markedBoardNumbers(board, [1, 61]), [1, 61, 0]);
});

test("all 100 permanent boards have a valid 5 by 5 layout and FREE center", () => {
  for (let number = 1; number <= 100; number += 1) {
    const value = getBoard(number);
    assert.equal(value.rows.length, 5);
    assert.ok(value.rows.every(row => row.length === 5));
    assert.equal(value.rows[2][2], 0);
  }
});

test("accepts a consistent selected-board state", () => {
  const match = {
    calledNumbers: [1, 16],
    players: { "101": { playerId: "101", displayName: "Player" } },
    playerBoards: { "101": 1 },
    boardSelections: { "1": "101" }
  };
  assert.equal(validateMatchState(match), null);
});

test("rejects duplicate, invalid, or inconsistent game state", () => {
  const base = {
    calledNumbers: [1, 16],
    players: { "101": { playerId: "101" } },
    playerBoards: { "101": 1 },
    boardSelections: { "1": "101" }
  };

  assert.equal(validateMatchState({ ...base, calledNumbers: [1, 1] }), "invalid_called_numbers");
  assert.equal(validateMatchState({ ...base, calledNumbers: [76] }), "invalid_called_numbers");
  assert.equal(validateMatchState({ ...base, boardSelections: {} }), "invalid_player_board");
  assert.equal(validateMatchState({ ...base, playerBoards: {} }), "no_selected_boards");
});
