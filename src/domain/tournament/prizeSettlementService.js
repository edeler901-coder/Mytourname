const { getDatabase } = require("../../config/firebase");
const { calculatePrizeDistribution } = require("./prizes");
const { accountReference, readValidBalance } = require("../accounts/accounts");

function getWinnerId(match) {
  const winner = match && match.winner;
  if (typeof winner === "string") return winner;
  if (winner && typeof winner.playerId === "string") return winner.playerId;
  if (winner && typeof winner.telegramId === "string") return winner.telegramId;
  return null;
}

function getMatchPlayers(match, label) {
  const ids = Object.keys(match && match.players || {});
  const winningId = getWinnerId(match);
  if (!match || match.status !== "completed" || ids.length !== 2 ||
      new Set(ids).size !== 2 || !winningId || !ids.includes(winningId)) {
    throw new Error(label + " must be completed with exactly two players and one winner.");
  }
  return { ids, winnerId: winningId, loserId: ids.find(id => id !== winningId) };
}

function samePlayers(actual, expected) {
  return actual.length === expected.length &&
    actual.every(id => expected.includes(id)) &&
    new Set(actual).size === new Set(expected).size;
}

function buildPrizeSettlement(tournament, tournamentDate) {
  if (!tournament || !/^\d{4}-\d{2}-\d{2}$/.test(tournamentDate)) {
    throw new Error("Tournament or tournament date is invalid.");
  }
  if (!tournament.knockout || tournament.knockout.status !== "completed") {
    throw new Error("Knockout tournament is not completed.");
  }
  if (tournament.prizeSettlement && tournament.prizeSettlement.status === "completed") {
    return { alreadySettled: true, settlement: tournament.prizeSettlement };
  }

  const rounds = tournament.knockout.rounds || {};
  const thirdRound = rounds.third_place;
  const finalRound = rounds.grand_final;
  const thirdMatchId = thirdRound && thirdRound.matches && thirdRound.matches[0];
  const finalMatchId = finalRound && finalRound.matches && finalRound.matches[0];
  const thirdMatch = thirdMatchId && tournament.matches && tournament.matches[thirdMatchId];
  const finalMatch = finalMatchId && tournament.matches && tournament.matches[finalMatchId];

  const semifinalRound = rounds.semi_finals;
  const semifinalIds = semifinalRound && semifinalRound.matches;
  if (!Array.isArray(semifinalIds) || semifinalIds.length !== 2) {
    throw new Error("Prize settlement requires exactly two completed semifinal matches.");
  }
  const semifinalMatches = semifinalIds.map(id => tournament.matches && tournament.matches[id]);
  const semifinalResults = semifinalMatches.map((match, index) =>
    getMatchPlayers(match, "Semifinal " + (index + 1))
  );
  const semifinalWinners = semifinalResults.map(result => result.winnerId);
  const semifinalLosers = semifinalResults.map(result => result.loserId);
  if (new Set([...semifinalWinners, ...semifinalLosers]).size !== 4) {
    throw new Error("Semifinals must produce four different players.");
  }

  const thirdResult = getMatchPlayers(thirdMatch, "Third-place match");
  const finalResult = getMatchPlayers(finalMatch, "Grand Final");
  if (!samePlayers(thirdResult.ids, semifinalLosers)) {
    throw new Error("Third-place match players must be exactly the two semifinal losers.");
  }
  if (!samePlayers(finalResult.ids, semifinalWinners)) {
    throw new Error("Grand Final players must be exactly the two semifinal winners.");
  }

  const finalists = tournament.knockout.finalists || [];
  const finalistIds = finalists.map(player => player && player.playerId).filter(Boolean);
  if (!samePlayers(finalistIds, semifinalWinners)) {
    throw new Error("Recorded finalists do not match the semifinal winners.");
  }

  const firstId = finalResult.winnerId;
  const secondId = finalResult.loserId;
  const thirdId = thirdResult.winnerId;
  const fourthId = thirdResult.loserId;
  if (new Set([firstId, secondId, thirdId, fourthId]).size !== 4) {
    throw new Error("First, second, third and fourth place must be four different players.");
  }

  const registrations = tournament.registrations || {};
  const playerIds = [firstId, secondId, thirdId, fourthId];
  const recipients = playerIds.slice(0, 3).map((playerId, index) => {
    const registration = registrations[playerId];
    if (!registration || registration.status !== "registered") {
      throw new Error("A prize winner does not have a valid tournament registration.");
    }
    const accountType = registration.paymentSource === "simulator_wallet" ? "simulator" : "player";
    const match = index === 2 ? thirdMatch : finalMatch;
    const player = match.players && match.players[playerId];
    return {
      playerId,
      displayName: player && player.displayName || registration.displayName || "Player",
      accountType,
      place: index + 1
    };
  });
  const fourthRegistration = registrations[fourthId];
  if (!fourthRegistration || fourthRegistration.status !== "registered") {
    throw new Error("Fourth-place player does not have a valid tournament registration.");
  }

  const fee = Number(tournament.entryFee);
  if (!Number.isSafeInteger(fee) || fee <= 0) {
    throw new Error("Tournament entry fee is invalid.");
  }
  const totalPool = Object.values(registrations).filter(item =>
    item && item.status === "registered" && Number(item.entryFee) === fee
  ).length * fee;
  if (!Number.isSafeInteger(totalPool) || totalPool <= 0) {
    throw new Error("Tournament prize pool is invalid.");
  }
  const distribution = calculatePrizeDistribution(totalPool);
  return {
    alreadySettled: false,
    settlement: {
      id: "prizes_" + tournamentDate,
      tournamentDate,
      status: "processing",
      totalPool,
      distribution,
      recipients: recipients.map((recipient, index) => ({
        ...recipient,
        amount: [distribution.first, distribution.second, distribution.third][index]
      })),
      houseAmount: distribution.house,
      createdAt: Date.now()
    }
  };
}

async function creditPrize(recipient, tournamentDate, settlementId) {
  const ref = accountReference(recipient.accountType, recipient.playerId);
  const transactionId = settlementId + "_" + recipient.place;
  let failure = null;
  const result = await ref.transaction(account => {
    failure = null;
    if (!account) {
      failure = "missing";
      return;
    }
    if (recipient.accountType === "simulator") {
      if (account.isSimulator !== true || account.accountType !== "simulator") {
        failure = "wrong_account_type";
        return;
      }
    } else if (account.isSimulator === true || account.accountType === "simulator") {
      failure = "wrong_account_type";
      return;
    }

    account.prizeTransactions = account.prizeTransactions || {};
    if (account.prizeTransactions[transactionId]) return account;
    let balance;
    try {
      balance = readValidBalance(account);
    } catch {
      failure = "invalid_balance";
      return;
    }
    account.balance = balance + recipient.amount;
    account.prizeTransactions[transactionId] = {
      type: "tournament_prize",
      tournamentDate,
      place: recipient.place,
      amount: recipient.amount,
      createdAt: Date.now(),
      status: "completed"
    };
    return account;
  });
  if (!result.committed && failure) {
    throw new Error("Prize credit failed for " + recipient.playerId + ": " + failure);
  }
  if (!result.snapshot.exists()) {
    throw new Error("Prize account disappeared during settlement.");
  }
}

async function settleTournamentPrizes(tournamentDate) {
  const db = getDatabase();
  const tournamentRef = db.ref("tournaments/" + tournamentDate);
  const snapshot = await tournamentRef.get();
  if (!snapshot.exists()) throw new Error("Tournament was not found.");

  const built = buildPrizeSettlement(snapshot.val(), tournamentDate);
  if (built.alreadySettled) {
    return { success: true, alreadySettled: true, settlement: built.settlement };
  }
  const settlement = built.settlement;
  const settlementRef = tournamentRef.child("prizeSettlement");
  const claim = await settlementRef.transaction(existing => {
    if (existing) return;
    return settlement;
  });
  const active = claim.snapshot.val();
  if (!active || active.id !== settlement.id) {
    throw new Error("Another prize settlement is already recorded.");
  }
  if (active.status === "completed") {
    return { success: true, alreadySettled: true, settlement: active };
  }

  for (const recipient of active.recipients) {
    await creditPrize(recipient, tournamentDate, active.id);
  }

  const houseRef = db.ref("houseEarnings/" + tournamentDate);
  const houseResult = await houseRef.transaction(existing => existing || {
    tournamentDate,
    settlementId: active.id,
    amount: active.houseAmount,
    totalPool: active.totalPool,
    createdAt: Date.now(),
    status: "recorded"
  });
  const houseRecord = houseResult.snapshot.val();
  if (!houseRecord || houseRecord.settlementId !== active.id ||
      Number(houseRecord.amount) !== Number(active.houseAmount)) {
    throw new Error("House commission record conflicts with this settlement.");
  }

  const completed = await settlementRef.transaction(existing => {
    if (!existing || existing.id !== active.id) return;
    if (existing.status === "completed") return existing;
    existing.status = "completed";
    existing.completedAt = Date.now();
    return existing;
  });
  if (!completed.snapshot.exists() || completed.snapshot.val().status !== "completed") {
    throw new Error("Prize settlement could not be marked completed.");
  }
  return { success: true, alreadySettled: false, settlement: completed.snapshot.val() };
}

module.exports = { buildPrizeSettlement, settleTournamentPrizes };
