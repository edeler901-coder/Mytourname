const { db } = require("../config/firebase");
const { PRIZE_SPLIT } = require("./tournamentConfig");

function money(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function sameMoney(a, b) {
  return money(a) === money(b);
}

async function creditTournamentPrize(tournamentDate, player, place, amount) {
  const playerId = String(player.telegramId || "");
  if (!playerId || !Number.isFinite(amount) || amount < 0) {
    throw new Error("Invalid tournament prize recipient or amount.");
  }
  const accountPath = player.isSimulator === true
    ? "simulators/" + playerId
    : "players/" + playerId;
  const accountRef = db.ref(accountPath);
  const before = await accountRef.once("value");
  if (!before.exists()) {
    throw new Error("Prize recipient account is missing: " + playerId);
  }

  const payoutId = "tournament_" + tournamentDate + "_" + place;
  let abortReason = null;
  const result = await accountRef.transaction(account => {
    abortReason = null;
    if (!account) {
      abortReason = "account_missing";
      return null;
    }
    account.tournamentPayouts = account.tournamentPayouts || {};
    if (account.tournamentPayouts[payoutId]) return account;
    const balance = Number(account.balance || 0);
    if (!Number.isFinite(balance) || balance < 0) {
      abortReason = "invalid_balance";
      return;
    }
    let mainAmount = amount;
    let bonusAmount = 0;
    if (place === "fourth" && player.isSimulator !== true) {
      const registration = account.tournamentRegistrations &&
        account.tournamentRegistrations[tournamentDate];
      mainAmount = registration && Number.isFinite(Number(registration.mainBalancePaid))
        ? money(registration.mainBalancePaid) : amount;
      bonusAmount = registration && Number.isFinite(Number(registration.bonusBalancePaid))
        ? money(registration.bonusBalancePaid) : 0;
      if (mainAmount < 0 || bonusAmount < 0 ||
          !sameMoney(mainAmount + bonusAmount, amount)) {
        abortReason = "invalid_refund_source";
        return;
      }
    }
    account.balance = money(balance + mainAmount);
    if (bonusAmount > 0) {
      const bonusBalance = Number(account.bonusBalance || 0);
      if (!Number.isFinite(bonusBalance) || bonusBalance < 0) {
        abortReason = "invalid_bonus_balance";
        return;
      }
      account.bonusBalance = money(bonusBalance + bonusAmount);
    }
    account.transactions = account.transactions || {};
    account.transactions[payoutId] = {
      type: place === "fourth" ? "tournament_entry_refund" : "tournament_prize",
      tournamentDate,
      place,
      amount,
      mainAmount,
      bonusAmount,
      status: "completed",
      createdAt: Date.now()
    };
    account.tournamentPayouts[payoutId] = {
      tournamentDate,
      place,
      amount,
      mainAmount,
      bonusAmount,
      status: "paid",
      paidAt: Date.now()
    };
    return account;
  });

  const saved = result.snapshot && result.snapshot.val();
  const payout = saved && saved.tournamentPayouts &&
    saved.tournamentPayouts[payoutId];
  if (!payout || payout.status !== "paid" || !sameMoney(payout.amount, amount)) {
    throw new Error("Prize credit failed for " + playerId + ": " +
      (abortReason || "transaction_not_committed_or_amount_mismatch"));
  }
  return {
    playerId,
    accountType: player.isSimulator === true ? "simulator" : "player",
    amount,
    place,
    alreadyPaid: !result.committed
  };
}


async function ensureTournamentCompletedFromResults(tournamentDate) {
  const tournamentRef = db.ref("tournaments/" + tournamentDate);
  const tournamentSnapshot = await tournamentRef.once("value");
  const tournament = tournamentSnapshot.val();
  if (!tournament) return false;

  const rounds = tournament.bracket && tournament.bracket.rounds || {};
  const finalEntry = rounds.final && Object.values(rounds.final.matches || {})[0];
  const thirdEntry = rounds.thirdPlace && Object.values(rounds.thirdPlace.matches || {})[0];
  if (!finalEntry || !thirdEntry || !finalEntry.matchId || !thirdEntry.matchId) return false;

  const [finalSnapshot, thirdSnapshot] = await Promise.all([
    db.ref("tournaments/" + tournamentDate + "/matches/" + finalEntry.matchId).once("value"),
    db.ref("tournaments/" + tournamentDate + "/matches/" + thirdEntry.matchId).once("value")
  ]);
  const finalMatch = finalSnapshot.val();
  const thirdMatch = thirdSnapshot.val();
  if (!finalMatch || finalMatch.status !== "completed" || !finalMatch.winner ||
      !thirdMatch || thirdMatch.status !== "completed" || !thirdMatch.winner) return false;

  const participantIds = [
    ...(finalEntry.players || []).map(player => String(player.telegramId)),
    ...(thirdEntry.players || []).map(player => String(player.telegramId))
  ];
  const finalWinnerId = String(finalMatch.winner.telegramId || "");
  const thirdWinnerId = String(thirdMatch.winner.telegramId || "");
  if (participantIds.length !== 4 || participantIds.some(id => !id) ||
      new Set(participantIds).size !== 4 ||
      !participantIds.slice(0, 2).includes(finalWinnerId) ||
      !participantIds.slice(2, 4).includes(thirdWinnerId)) return false;

  const statusRef = tournamentRef.child("status");
  const statusSnapshot = await statusRef.once("value");
  const currentStatus = statusSnapshot.val();
  if (!["completed", "assigned", "in_progress"].includes(currentStatus)) return false;

  if (currentStatus !== "completed") {
    const result = await statusRef.transaction(current => {
      if (current === "completed") return current;
      if (current === "assigned" || current === "in_progress") return "completed";
      if (current === null) return null;
      return;
    });
    const savedStatus = result.snapshot && result.snapshot.val();
    if ((!result.committed && savedStatus !== "completed") || savedStatus !== "completed") {
      return false;
    }
  }

  await tournamentRef.update({
    completedAt: tournament.completedAt || Date.now(),
    "bracket/status": "completed",
    "bracket/thirdPlaceStatus": "completed",
    "bracket/finalStatus": "completed"
  });
  return true;
}

async function settleTournament(tournamentDate) {
  const tournamentRef = db.ref("tournaments/" + tournamentDate);
  const snapshot = await tournamentRef.once("value");
  const tournament = snapshot.val();
  if (!tournament) {
    console.warn("Tournament settlement skipped: tournament record missing:", tournamentDate);
    return null;
  }
  if (tournament.status !== "completed") {
    const completedFromResults = await ensureTournamentCompletedFromResults(tournamentDate);
    if (!completedFromResults) {
      console.warn("Tournament settlement waiting: final and third-place results are not both verified, or tournament status cannot be completed:", tournament.status, tournamentDate);
      return null;
    }
  }

  const rounds = tournament.bracket && tournament.bracket.rounds || {};
  const finalEntry = rounds.final && Object.values(rounds.final.matches || {})[0];
  const thirdEntry = rounds.thirdPlace && Object.values(rounds.thirdPlace.matches || {})[0];
  if (!finalEntry || !thirdEntry) {
    throw new Error("Final and third-place match records are required before settlement.");
  }

  const [finalSnapshot, thirdSnapshot] = await Promise.all([
    db.ref("tournaments/" + tournamentDate + "/matches/" + finalEntry.matchId).once("value"),
    db.ref("tournaments/" + tournamentDate + "/matches/" + thirdEntry.matchId).once("value")
  ]);
  const finalMatch = finalSnapshot.val();
  const thirdMatch = thirdSnapshot.val();
  if (!finalMatch || finalMatch.status !== "completed" || !finalMatch.winner ||
      !thirdMatch || thirdMatch.status !== "completed" || !thirdMatch.winner) {
    throw new Error("Tournament settlement is waiting for confirmed final results.");
  }

  const firstId = String(finalMatch.winner.telegramId);
  const first = (finalEntry.players || []).find(p => String(p.telegramId) === firstId);
  const second = (finalEntry.players || []).find(p => String(p.telegramId) !== firstId);
  const thirdId = String(thirdMatch.winner.telegramId);
  const third = (thirdEntry.players || []).find(p => String(p.telegramId) === thirdId);
  const fourth = (thirdEntry.players || []).find(p => String(p.telegramId) !== thirdId);
  if (!first || !second || !third || !fourth) {
    throw new Error("Tournament placement records do not match their match participants.");
  }

  const registrations = Object.values(tournament.registrations || {})
    .filter(entry => entry && entry.status === "registered");
  const grossPot = money(registrations.reduce((sum, entry) =>
    sum + Number(entry.entryFee || tournament.entryFee || 0), 0));
  if (!Number.isFinite(grossPot) || grossPot <= 0) {
    throw new Error("Tournament prize pool is invalid.");
  }

  // Return fourth place's entry stake first; the existing split applies to
  // the remaining prize pool, so the four allocations still total 100%.
  const fourthRefund = money(Number(tournament.entryFee || 200));
  const distributablePot = money(grossPot - fourthRefund);
  if (!Number.isFinite(fourthRefund) || fourthRefund <= 0 || distributablePot < 0) {
    throw new Error("Tournament prize pool cannot cover the fourth-place stake refund.");
  }

  const amounts = {
    first: money(distributablePot * PRIZE_SPLIT.first / 100),
    second: money(distributablePot * PRIZE_SPLIT.second / 100),
    third: money(distributablePot * PRIZE_SPLIT.third / 100),
    fourth: fourthRefund,
    house: money(distributablePot * PRIZE_SPLIT.house / 100)
  };
  const totalAllocated = money(
    amounts.first + amounts.second + amounts.third + amounts.fourth + amounts.house
  );
  if (!sameMoney(totalAllocated, grossPot)) {
    throw new Error("Settlement totals do not equal gross prize pool; no settlement can be finalized.");
  }

  // Each account transaction has its own stable tournament/place payout ID.
  // Retrying after a partial failure verifies prior credits instead of adding them again.
  const paid = [];
  paid.push(await creditTournamentPrize(tournamentDate, first, "first", amounts.first));
  paid.push(await creditTournamentPrize(tournamentDate, second, "second", amounts.second));
  paid.push(await creditTournamentPrize(tournamentDate, third, "third", amounts.third));
  paid.push(await creditTournamentPrize(tournamentDate, fourth, "fourth", amounts.fourth));

  if (paid.length !== 4 || !sameMoney(
    paid.reduce((sum, receipt) => sum + receipt.amount, 0) + amounts.house,
    grossPot
  )) {
    throw new Error("Wallet payout receipts failed settlement total verification.");
  }

  // The house share is recorded once. Verify an existing ledger entry instead
  // of silently accepting a conflicting amount from an earlier attempt.
  const houseResult = await db.ref("houseLedger/" + tournamentDate).transaction(current => {
    if (current) return current;
    return {
      tournamentDate,
      type: "tournament_house_commission",
      amount: amounts.house,
      grossPot,
      status: "recorded",
      recordedAt: Date.now()
    };
  });
  const houseLedger = houseResult.snapshot && houseResult.snapshot.val();
  if (!houseLedger || houseLedger.status !== "recorded" ||
      !sameMoney(houseLedger.amount, amounts.house) ||
      !sameMoney(houseLedger.grossPot, grossPot)) {
    throw new Error("House ledger verification failed; tournament will remain unsettled.");
  }

  const settlement = {
    tournamentDate,
    status: "paid",
    grossPot,
    distributablePot,
    fourthRefund: amounts.fourth,
    prizeSplit: PRIZE_SPLIT,
    amounts,
    placements: {
      first: { telegramId: String(first.telegramId), displayName: first.displayName || first.username || null },
      second: { telegramId: String(second.telegramId), displayName: second.displayName || second.username || null },
      third: { telegramId: String(third.telegramId), displayName: third.displayName || third.username || null },
      fourth: { telegramId: String(fourth.telegramId), displayName: fourth.displayName || fourth.username || null }
    },
    paid,
    settledAt: Date.now()
  };

  const settlementResult = await tournamentRef.child("settlement").transaction(current => {
    if (current && current.status === "paid") return current;
    return settlement;
  });
  const savedSettlement = settlementResult.snapshot && settlementResult.snapshot.val();
  if (!savedSettlement || savedSettlement.status !== "paid" ||
      !sameMoney(savedSettlement.grossPot, grossPot) ||
      !sameMoney(savedSettlement.amounts && savedSettlement.amounts.first, amounts.first) ||
      !sameMoney(savedSettlement.amounts && savedSettlement.amounts.second, amounts.second) ||
      !sameMoney(savedSettlement.amounts && savedSettlement.amounts.third, amounts.third) ||
      !sameMoney(savedSettlement.amounts && savedSettlement.amounts.fourth, amounts.fourth) ||
      !sameMoney(savedSettlement.amounts && savedSettlement.amounts.house, amounts.house)) {
    throw new Error("Saved settlement verification failed.");
  }

  console.log("Tournament prizes settled and verified:", tournamentDate, {
    amounts,
    alreadyPaid: paid.filter(receipt => receipt.alreadyPaid).length,
    newlyPaid: paid.filter(receipt => !receipt.alreadyPaid).length
  });
  return savedSettlement;
}

module.exports = { settleTournament, ensureTournamentCompletedFromResults };
