const TIME_ZONE = "Africa/Addis_Ababa";

const TOURNAMENT = Object.freeze({
  ENTRY_FEE: 200,
  REGISTRATION_CLOSE_HOUR: 0,
  PRELIMINARY_GROUP_COUNT: 32,
  BOARD_SELECTION_SECONDS: 100,
  TIME_ZONE
});

const PRIZES = Object.freeze({
  FIRST: 0.50,
  SECOND: 0.30,
  THIRD: 0.10,
  HOUSE: 0.10
});

const ROOMS = Object.freeze({
  preliminary: {
    groupCount: TOURNAMENT.PRELIMINARY_GROUP_COUNT
  }
});

module.exports = { TIME_ZONE, TOURNAMENT, PRIZES, ROOMS };
