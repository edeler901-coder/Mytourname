function normalizeCode(value) {
  return String(value || "").trim().toUpperCase();
}

function validBoardNumber(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 100 ? number : null;
}

module.exports = { normalizeCode, validBoardNumber };
