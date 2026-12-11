const PLAY_BINGO_STAKE = 10;

async function chargePlayBingoStake(db, telegramId, gameId) {
  const playerRef = db.ref("players/" + telegramId);
  const paymentId = "play_bingo_" + gameId + "_" + telegramId;
  let reason = null;
  const paymentCreatedAt = Date.now();
  const result = await playerRef.transaction(player => {
    reason = null;
    if (!player) { reason = "wallet_missing_in_transaction"; return null; }
    player.playBingoPayments = player.playBingoPayments || {};
    const prior = player.playBingoPayments[paymentId];
    if (prior && prior.status === "completed" && Number(prior.amount) === PLAY_BINGO_STAKE) return player;
    const balance = Number(player.balance);
    const bonusBalance = Number(player.bonusBalance || 0);
    if (!Number.isFinite(balance) || !Number.isFinite(bonusBalance) || balance < 0 || bonusBalance < 0) {
      reason = "Your wallet balance is invalid."; return;
    }
    if (balance + bonusBalance < PLAY_BINGO_STAKE) {
      reason = "Insufficient balance. Play Bingo costs 10 Br per cartela.";
      return;
    }
    const mainPaid = Math.min(balance, PLAY_BINGO_STAKE);
    const bonusPaid = PLAY_BINGO_STAKE - mainPaid;
    player.balance = balance - mainPaid;
    player.bonusBalance = bonusBalance - bonusPaid;
    player.playBingoPayments[paymentId] = {
      type: "play_bingo_cartela_stake", amount: PLAY_BINGO_STAKE,
      mainBalancePaid: mainPaid, bonusBalancePaid: bonusPaid,
      gameId, status: "completed", createdAt: paymentCreatedAt
    };
    return player;
  });
  const latest = (await playerRef.once("value")).val();
  const payment = latest && latest.playBingoPayments && latest.playBingoPayments[paymentId];
  if (!payment || payment.status !== "completed" || Number(payment.amount) !== PLAY_BINGO_STAKE) {
    throw new Error(reason || "Could not charge the 10 Br cartela stake. No cartela was reserved.");
  }
  return {
    paymentId,
    newlyCharged: Number(payment.createdAt) === paymentCreatedAt,
    balance: Number(latest.balance),
    bonusBalance: Number(latest.bonusBalance || 0)
  };
}

async function refundPlayBingoStake(db, telegramId, paymentId) {
  if (!paymentId) return;
  const playerRef = db.ref("players/" + telegramId);
  await playerRef.transaction(player => {
    if (!player || !player.playBingoPayments || !player.playBingoPayments[paymentId]) return;
    const payment = player.playBingoPayments[paymentId];
    if (payment.status !== "completed") return player;
    player.balance = Number(player.balance || 0) + Number(payment.mainBalancePaid || 0);
    player.bonusBalance = Number(player.bonusBalance || 0) + Number(payment.bonusBalancePaid || 0);
    payment.status = "refunded";
    payment.refundedAt = Date.now();
    return player;
  });
}

module.exports = { PLAY_BINGO_STAKE, chargePlayBingoStake, refundPlayBingoStake };
