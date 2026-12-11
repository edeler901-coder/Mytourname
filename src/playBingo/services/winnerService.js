function hasWinningPattern(rows, drawnNumbers) {
  if (!Array.isArray(rows) || rows.length !== 5) return false;
  const called = new Set((drawnNumbers || []).map(Number));
  const marked = (row, column) => {
    const number = Number(rows[row] && rows[row][column]);
    return number === 0 || called.has(number);
  };

  for (let row = 0; row < 5; row += 1) {
    if ([0, 1, 2, 3, 4].every(column => marked(row, column))) return true;
  }
  for (let column = 0; column < 5; column += 1) {
    if ([0, 1, 2, 3, 4].every(row => marked(row, column))) return true;
  }
  if ([0, 1, 2, 3, 4].every(index => marked(index, index))) return true;
  if ([0, 1, 2, 3, 4].every(index => marked(index, 4 - index))) return true;
  return false;
}

module.exports = { hasWinningPattern };
