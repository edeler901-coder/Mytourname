const playerRef = (db, id) => db.ref("players/" + String(id));
const transferRef = (db, id) => db.ref("walletTransfers/" + String(id));

async function processPlayerTransfer(db, transferId, senderId) {
  const ref = transferRef(db, transferId);
  const snap = await ref.once("value");
  const transfer = snap.val();
  if (!transfer || String(transfer.senderId) !== String(senderId)) throw new Error("Transfer record not found.");
  if (!Number.isSafeInteger(Number(transfer.amount)) || Number(transfer.amount) < 10 || Number(transfer.amount) > 1000000 || String(transfer.senderId) === String(transfer.recipientId)) throw new Error("Transfer details are invalid.");
  if (transfer.status === "completed") return { status: "completed", transfer };
  if (!["processing", "credit_pending"].includes(transfer.status)) throw new Error("Transfer is not ready to process.");

  let debitProblem = null;
  const debit = await playerRef(db, senderId).transaction(player => {
    debitProblem = null;
    if (!player) { debitProblem = "sender_missing"; return null; }
    if (player.phoneVerified !== true) { debitProblem = "sender_phone_unverified"; return; }
    player.transferDebits = player.transferDebits || {};
    player.transactions = player.transactions || {};
    const prior = player.transferDebits[transferId];
    if (prior) {
      if (Number(prior.amount) !== Number(transfer.amount) || String(prior.recipientId) !== String(transfer.recipientId)) { debitProblem = "debit_reference_conflict"; return; }
      return player;
    }
    if (Number(player.balance || 0) < Number(transfer.amount)) { debitProblem = "insufficient_funds"; return; }
    player.balance = Number(player.balance || 0) - Number(transfer.amount);
    player.transferDebits[transferId] = { amount: Number(transfer.amount), recipientId: String(transfer.recipientId), debitedAt: Date.now() };
    player.transactions[transferId] = { type: "player_transfer_sent", amount: Number(transfer.amount), recipientId: String(transfer.recipientId), status: "pending", createdAt: Number(transfer.createdAt || Date.now()) };
    return player;
  });
  if (!debit.committed || !debit.snapshot.child("transferDebits/" + transferId).exists()) {
    if (debitProblem === "insufficient_funds") throw new Error("Your Main Balance is insufficient.");
    if (debitProblem === "sender_missing") throw new Error("Sender account record is missing.");
    if (debitProblem === "sender_phone_unverified") throw new Error("Sender phone number is not verified.");
    if (debitProblem === "debit_reference_conflict") throw new Error("Transfer debit reference conflict.");
    throw new Error("Sender debit could not be verified: " + String(debitProblem || "unknown"));
  }

  await ref.update({ status: "credit_pending", debitCompleted: true, updatedAt: Date.now() });
  let creditProblem = null;
  const credit = await playerRef(db, transfer.recipientId).transaction(player => {
    creditProblem = null;
    if (!player) { creditProblem = "recipient_missing"; return null; }
    if (player.phoneVerified !== true) { creditProblem = "recipient_phone_unverified"; return; }
    player.transferCredits = player.transferCredits || {};
    player.transactions = player.transactions || {};
    const prior = player.transferCredits[transferId];
    if (prior) {
      if (Number(prior.amount) !== Number(transfer.amount) || String(prior.senderId) !== String(senderId)) { creditProblem = "credit_reference_conflict"; return; }
      return player;
    }
    player.bonusBalance = Number(player.bonusBalance || 0) + Number(transfer.amount);
    player.transferCredits[transferId] = { amount: Number(transfer.amount), senderId: String(senderId), creditedAt: Date.now() };
    player.transactions[transferId] = { type: "player_transfer_received", amount: Number(transfer.amount), senderId: String(senderId), wallet: "bonusBalance", status: "completed", createdAt: Number(transfer.createdAt || Date.now()) };
    return player;
  });
  if (!credit.committed || !credit.snapshot.child("transferCredits/" + transferId).exists()) {
    await playerRef(db, senderId).child("transactions/" + transferId).update({ status: "pending" });
    await ref.update({ status: "credit_pending", debitCompleted: true, creditCompleted: false, lastError: creditProblem || "recipient_credit_unverified", updatedAt: Date.now() });
    return { status: "credit_pending", transfer: (await ref.once("value")).val() };
  }

  // Update only the sender's transfer-history child. A transaction on the entire
  // player record can conflict with unrelated wallet/profile writes.
  try {
    const senderTransactionRef = playerRef(db, senderId).child("transactions/" + transferId);
    const senderTransaction = await senderTransactionRef.once("value");
    if (!senderTransaction.exists()) throw new Error("sender_transaction_missing");
    await senderTransactionRef.update({ status: "completed" });
  } catch (error) {
    await ref.update({
      status: "credit_pending",
      debitCompleted: true,
      creditCompleted: true,
      lastError: "sender_status_update_pending",
      updatedAt: Date.now()
    });
    return { status: "credit_pending", transfer: (await ref.once("value")).val() };
  }

  await ref.update({ status: "completed", debitCompleted: true, creditCompleted: true, completedAt: Date.now(), updatedAt: Date.now(), lastError: null });
  return { status: "completed", transfer: (await ref.once("value")).val() };
}

async function cancelPlayerTransfer(db, transferId, senderId) {
  const result = await transferRef(db, transferId).transaction(current => {
    if (!current || String(current.senderId) !== String(senderId) || current.status !== "awaiting_confirmation") return;
    current.status = "cancelled";
    current.cancelledAt = Date.now();
    return current;
  });
  return !!(result.committed && result.snapshot.val() && result.snapshot.val().status === "cancelled");
}

module.exports = { processPlayerTransfer, cancelPlayerTransfer };
