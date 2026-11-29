const { PRIZES } = require("../../config/tournament");

function calculatePrizeDistribution(totalPool) {
  if (!Number.isSafeInteger(totalPool) || totalPool < 0) {
    throw new TypeError("Prize pool must be a non-negative whole number of Br.");
  }

  const first = Math.floor(totalPool * PRIZES.FIRST);
  const second = Math.floor(totalPool * PRIZES.SECOND);
  const third = Math.floor(totalPool * PRIZES.THIRD);
  const house = totalPool - first - second - third;

  return Object.freeze({ first, second, third, house, total: totalPool });
}

module.exports = { calculatePrizeDistribution };
