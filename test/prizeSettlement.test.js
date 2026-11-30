const test = require("node:test");
const assert = require("node:assert/strict");
const { buildPrizeSettlement } = require("../src/domain/tournament/prizeSettlementService");

function makeTournament() {
  return {
    entryFee: 200,
    registrations: {
      p1: { status: "registered", entryFee: 200, paymentSource: "player_wallet" },
      p2: { status: "registered", entryFee: 200, paymentSource: "player_wallet" },
      p3: { status: "registered", entryFee: 200, paymentSource: "simulator_wallet" },
      p4: { status: "registered", entryFee: 200, paymentSource: "player_wallet" }
    },
    knockout: {
      status: "completed",
      rounds: {
        third_place: { matches: ["third_match"] },
        grand_final: { matches: ["final_match"] }
      }
    },
    matches: {
      third_match: {
        status: "completed",
        winner: { playerId: "p3" },
        players: {
          p3: { displayName: "Simulator 3" },
          p4: { displayName: "Player 4" }
        }
      },
      final_match: {
        status: "completed",
        winner: { playerId: "p1" },
        players: {
          p1: { displayName: "Player 1" },
          p2: { displayName: "Player 2" }
        }
      }
    }
  };
}

test("prize settlement derives first, second and third from completed matches", () => {
  const result = buildPrizeSettlement(makeTournament(), "2026-12-01");
  assert.equal(result.settlement.totalPool, 800);
  assert.deepEqual(result.settlement.recipients.map(item => ({
    playerId: item.playerId,
    place: item.place,
    amount: item.amount,
    accountType: item.accountType
  })), [
    { playerId: "p1", place: 1, amount: 400, accountType: "player" },
    { playerId: "p2", place: 2, amount: 240, accountType: "player" },
    { playerId: "p3", place: 3, amount: 80, accountType: "simulator" }
  ]);
  assert.equal(result.settlement.houseAmount, 80);
});

test("settlement refuses to pay before third-place match and final are complete", () => {
  const tournament = makeTournament();
  tournament.matches.third_match.status = "in_progress";
  assert.throws(() => buildPrizeSettlement(tournament, "2026-12-01"), /Third-place match/);
});

test("settlement refuses duplicate or unregistered prize winners", () => {
  const tournament = makeTournament();
  tournament.matches.third_match.winner = { playerId: "p1" };
  assert.throws(() => buildPrizeSettlement(tournament, "2026-12-01"), /three different/);
});

test("completed settlement is recognized as already settled", () => {
  const tournament = makeTournament();
  tournament.prizeSettlement = { id: "prizes_2026-12-01", status: "completed" };
  const result = buildPrizeSettlement(tournament, "2026-12-01");
  assert.equal(result.alreadySettled, true);
});
