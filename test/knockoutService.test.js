const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ROUND_ORDER,
  semifinalLosers
} = require("../src/domain/tournament/knockoutService");

test("third-place match is ordered before the grand final", () => {
  const keys = ROUND_ORDER.map(round => round.key);
  assert.ok(keys.indexOf("third_place") < keys.indexOf("grand_final"));
});

test("third-place contenders are the two semifinal losers", () => {
  const matches = [
    {
      matchId: "semi_1",
      winner: { playerId: "playerA" },
      players: {
        playerA: { displayName: "A" },
        playerB: { displayName: "B" }
      }
    },
    {
      matchId: "semi_2",
      winner: { playerId: "playerC" },
      players: {
        playerC: { displayName: "C" },
        playerD: { displayName: "D" }
      }
    }
  ];

  const losers = semifinalLosers(matches);
  assert.deepEqual(losers.map(player => player.playerId).sort(), ["playerB", "playerD"]);
  assert.deepEqual(losers.map(player => player.displayName).sort(), ["B", "D"]);
});

test("third-place contender extraction rejects invalid semifinal data", () => {
  assert.throws(() => semifinalLosers([
    {
      matchId: "semi_1",
      winner: { playerId: "playerA" },
      players: { playerA: { displayName: "A" } }
    }
  ]));
});
