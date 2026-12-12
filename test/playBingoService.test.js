const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getBoard,
  hasFourCorners
} = require("../src/services/playBingoService");

test("Play Bingo has 200 stable, distinct 5x5 cartelas", () => {
  const layouts = new Set();

  for (let number = 1; number <= 200; number += 1) {
    const board = getBoard(number);
    assert.equal(board.boardNumber, number);
    assert.equal(board.rows.length, 5);
    assert.ok(board.rows.every(row => row.length === 5));
    assert.equal(board.rows[2][2], 0);

    const values = board.rows.flat().filter(value => value !== 0);
    assert.equal(values.length, 24);
    assert.equal(new Set(values).size, 24);

    const signature = JSON.stringify(board.card);
    assert.equal(layouts.has(signature), false);
    layouts.add(signature);
  }
});

test("Play Bingo accepts only all four called corners", () => {
  const board = getBoard(37).card;
  const corners = [board.B[0], board.O[0], board.B[4], board.O[4]];

  assert.equal(hasFourCorners(37, corners), true);
  assert.equal(hasFourCorners(37, corners.slice(0, 3)), false);
});
