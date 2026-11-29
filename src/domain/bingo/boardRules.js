const BOARD_COUNT = 100;
const BOARD_COLUMNS = Object.freeze({
  B: [1, 15],
  I: [16, 30],
  N: [31, 45],
  G: [46, 60],
  O: [61, 75]
});
const FREE_CELL_VALUE = 0;

function isValidBoardNumber(boardNumber) {
  return Number.isInteger(boardNumber) &&
    boardNumber >= 1 &&
    boardNumber <= BOARD_COUNT;
}

module.exports = {
  BOARD_COUNT,
  BOARD_COLUMNS,
  FREE_CELL_VALUE,
  isValidBoardNumber
};
