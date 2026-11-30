const { BOARD_COUNT, FREE_CELL_VALUE } = require("./boardRules");

function createRandom(seed) {
  let state = seed >>> 0;
  return function random() {
    state += 0x6D2B79F5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleRange(min, max, count, random) {
  const values = Array.from({ length: max - min + 1 }, (_, index) => min + index);
  for (let index = values.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [values[index], values[swapIndex]] = [values[swapIndex], values[index]];
  }
  return values.slice(0, count).sort((a, b) => a - b);
}

function buildBoard(boardNumber) {
  if (!Number.isInteger(boardNumber) || boardNumber < 1 || boardNumber > BOARD_COUNT) {
    throw new RangeError("Board number must be between 1 and 100.");
  }

  const random = createRandom(boardNumber * 104729 + 7919);
  const columns = [
    sampleRange(1, 15, 5, random),
    sampleRange(16, 30, 5, random),
    sampleRange(31, 45, 5, random),
    sampleRange(46, 60, 5, random),
    sampleRange(61, 75, 5, random)
  ];

  const rows = Array.from({ length: 5 }, (_, row) =>
    columns.map((column, col) =>
      row === 2 && col === 2 ? FREE_CELL_VALUE : column[row]
    )
  );

  return Object.freeze({
    boardNumber,
    columns: ["B", "I", "N", "G", "O"],
    rows
  });
}

const BOARDS = Object.freeze(
  Array.from({ length: BOARD_COUNT }, (_, index) => buildBoard(index + 1))
);

function getBoard(boardNumber) {
  return Number.isInteger(boardNumber) ? BOARDS[boardNumber - 1] || null : null;
}

module.exports = { BOARDS, buildBoard, getBoard };
