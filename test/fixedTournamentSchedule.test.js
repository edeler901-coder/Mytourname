const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getFixedRoundStart,
  createGroupSchedule
} = require("../src/services/tournamentConfig");

function addisTime(iso) {
  return new Date(iso).toLocaleTimeString("en-GB", {
    timeZone: "Africa/Addis_Ababa",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  });
}

test("fixed knockout round starts use the approved Addis Ababa schedule", () => {
  const date = "2026-12-05";
  const expected = {
    round32: "19:15",
    round16: "20:40",
    quarterfinals: "21:25",
    semifinals: "21:50",
    thirdPlace: "22:05",
    final: "22:15"
  };

  for (const [roundKey, time] of Object.entries(expected)) {
    assert.equal(addisTime(getFixedRoundStart(date, roundKey)), time);
  }
});

test("preliminary matches start at 4:30 PM and remain five minutes apart", () => {
  const schedule = createGroupSchedule(new Date(Date.UTC(2026, 11, 5, 13, 30)));
  assert.equal(schedule.length, 32);
  assert.equal(addisTime(schedule[0].startTime), "16:30");
  assert.equal(addisTime(schedule[31].startTime), "19:05");
  assert.equal(
    new Date(schedule[1].startTime).getTime() - new Date(schedule[0].startTime).getTime(),
    5 * 60 * 1000
  );
});

test("fixed schedule rejects invalid dates and unknown rounds", () => {
  assert.throws(() => getFixedRoundStart("2026-02-30", "round32"));
  assert.throws(() => getFixedRoundStart("2026-12-05", "unknown"));
});
