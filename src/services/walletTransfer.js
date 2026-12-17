const crypto = require("crypto");

const PENDING_PATH = "pendingWalletTransfers";
const REFERENCES_PATH = "transferReferences";

function playerRef(db, id) {
  return db.ref("players/" + String(id));
}

function matchesTransaction(transaction, type, amount, otherId) {
  return !!(
    transaction &&
    transaction.type === type &&
    Number(transaction.amount) === Number(amount) &&
    String(type === "transfer_sent" ? transaction.to : transaction.from) === String(otherId)
  );
}

async function writeFinalState(db, transfer, status, extra = {}) {
  const now = Date.now();
  const finalRecord = { ...transfer, ...extra, status, updatedAt: now };
  if (status === "completed") finalRecord.completedAt = now;
  if (status === "refunded") finalRecord.refundedAt = now;
  if (status === "failed") finalRecord.failedAt = now;

  await db.ref().update({
    [REFERENCES_PATH + "/" + transfer.transferId]: finalRecord,
    [PENDING_PATH + "/" + transfer.transferId]: null
  });
  return finalRecord;
}

async function refundSender(db, transfer) {
  const result = await playerRef(db, transfer.senderId).transaction(player => {
    if (!player) return null;
    player.transactions = player.transactions || {};
    const tx = player.transactions[transfer.transferId];
    if (!tx) return player;
    if (!matchesTransaction(tx, "transfer_sent", transfer.amount, transfer.recipientId)) return;
    if (tx.status === "refunded") return player;
    if (tx.status !== "pending") return;
    player.balance = Number(player.balance || 0) + Number(transfer.amount);
    tx.status = "refunded";
    tx.refundedAt = Date.now();
    return player;
  });

  const player = result.snapshot && result.snapshot.val();
  const tx = player && player.transactions && player.transactions[transfer.transferId];
  if (tx && tx.status === "refunded") return true;
  if (tx && tx.status === "pending") throw new Error("Transfer refund did not commit.");
  return false;
}

async function processPendingTransfer(db, transferId) {
  const pendingRef = db.ref(PENDING_PATH + "/" + transferId);
  const snapshot = await pendingRef.once("value");
  let transfer = snapshot.val();
  if (!transfer) {
    const archived = (await db.ref(REFERENCES_PATH + "/" + transferId).once("value")).val();
    return archived || { transferId, status: "missing" };
  }

  transfer = { ...transfer, transferId };
  const senderId = String(transfer.senderId || "");
  const recipientId = String(transfer.recipientId || "");
  const amount = Number(transfer.amount);
  if (!senderId || !recipientId || senderId === recipientId || !Number.isSafeInteger(amount) || amount < 10) {
    await writeFinalState(db, transfer, "failed", { reason: "invalid_transfer_record" });
    return { ...transfer, status: "failed" };
  }

  if (transfer.status === "completed") {
    await playerRef(db, senderId).transaction(player => {
      if (!player || !player.transactions || !player.transactions[transferId]) return player;
      const tx = player.transactions[transferId];
      if (matchesTransaction(tx, "transfer_sent", amount, recipientId) && tx.status === "pending") {
        tx.status = "completed";
        tx.completedAt = Date.now();
      }
      return player;
    });
    await writeFinalState(db, transfer, "completed");
    return { ...transfer, status: "completed" };
  }

  const senderBeforeDebit = (await playerRef(db, senderId).child("transactions/" + transferId).once("value")).val();
  if (senderBeforeDebit && matchesTransaction(senderBeforeDebit, "transfer_sent", amount, recipientId) && senderBeforeDebit.status === "refunded") {
    const recipientAlreadyCredited = (await playerRef(db, recipientId).child("transactions/" + transferId).once("value")).val();
    if (recipientAlreadyCredited && matchesTransaction(recipientAlreadyCredited, "transfer_received", amount, senderId)) {
      throw new Error("Transfer has conflicting refund and recipient-credit records; manual reconciliation required.");
    }
    return writeFinalState(db, transfer, "refunded", { reason: "sender_already_refunded" });
  }

  let debitReason = null;
  const debit = await playerRef(db, senderId).transaction(player => {
    debitReason = null;
    if (!player) {
      debitReason = "sender_missing";
      return null;
    }
    player.transactions = player.transactions || {};
    const existing = player.transactions[transferId];
    if (existing) {
      if (matchesTransaction(existing, "transfer_sent", amount, recipientId) && existing.status !== "refunded") return player;
      debitReason = "sender_transaction_conflict";
      return;
    }
    const balance = Number(player.balance);
    if (!Number.isFinite(balance) || balance < amount) {
      debitReason = "insufficient_funds";
      return;
    }
    player.balance = balance - amount;
    player.transactions[transferId] = {
      type: "transfer_sent",
      amount,
      to: recipientId,
      status: "pending",
      createdAt: Number(transfer.createdAt) || Date.now()
    };
    return player;
  });

  if (!debit.committed) {
    if (debitReason === "insufficient_funds" || debitReason === "sender_missing") {
      const finalRecord = await writeFinalState(db, transfer, "failed", { reason: debitReason });
      return finalRecord;
    }
    throw new Error("Sender debit was not confirmed: " + (debitReason || "unknown reason"));
  }

  let creditReason = null;
  const credit = await playerRef(db, recipientId).transaction(player => {
    creditReason = null;
    if (!player) {
      creditReason = "recipient_missing";
      return null;
    }
    player.transactions = player.transactions || {};
    const existing = player.transactions[transferId];
    if (existing) {
      if (matchesTransaction(existing, "transfer_received", amount, senderId)) return player;
      creditReason = "recipient_transaction_conflict";
      return;
    }
    const bonusBalance = Number(player.bonusBalance || 0);
    if (!Number.isFinite(bonusBalance)) {
      creditReason = "invalid_recipient_bonus_balance";
      return;
    }
    player.bonusBalance = bonusBalance + amount;
    player.transactions[transferId] = {
      type: "transfer_received",
      amount,
      from: senderId,
      status: "completed",
      createdAt: Number(transfer.createdAt) || Date.now()
    };
    return player;
  });

  if (!credit.committed) {
    const refunded = await refundSender(db, transfer);
    if (!refunded) throw new Error("Recipient credit failed and sender refund needs manual review.");
    return writeFinalState(db, transfer, "refunded", { reason: creditReason || "recipient_credit_rejected" });
  }

  const senderFinal = await playerRef(db, senderId).transaction(player => {
    if (!player || !player.transactions || !player.transactions[transferId]) return null;
    const tx = player.transactions[transferId];
    if (!matchesTransaction(tx, "transfer_sent", amount, recipientId)) return;
    if (tx.status === "refunded") return;
    tx.status = "completed";
    tx.completedAt = Date.now();
    return player;
  });
  const finalSender = senderFinal.snapshot && senderFinal.snapshot.val();
  const finalTx = finalSender && finalSender.transactions && finalSender.transactions[transferId];
  if (!finalTx || finalTx.status !== "completed") {
    throw new Error("Recipient was credited but sender transfer finalization needs recovery.");
  }

  return writeFinalState(db, transfer, "completed");
}

async function createAndProcessTransfer(db, { senderId, recipientId, amount }) {
  const transferId = crypto.randomBytes(12).toString("base64url");
  const transfer = {
    senderId: String(senderId),
    recipientId: String(recipientId),
    amount: Number(amount),
    status: "pending",
    createdAt: Date.now()
  };
  const reservation = await db.ref(PENDING_PATH + "/" + transferId).transaction(current => {
    if (current) return;
    return transfer;
  });
  if (!reservation.committed) throw new Error("Could not reserve a unique transfer reference.");

  try {
    await db.ref(REFERENCES_PATH + "/" + transferId).set({ ...transfer, transferId });
    return await processPendingTransfer(db, transferId);
  } catch (error) {
    console.error("Wallet transfer remains pending for recovery:", transferId, error.message);
    return { ...transfer, transferId, status: "pending", error: error.message };
  }
}

async function recoverPendingTransfers(db) {
  const snapshot = await db.ref(PENDING_PATH).once("value");
  const pending = snapshot.val() || {};
  const results = [];
  for (const transferId of Object.keys(pending)) {
    try {
      results.push(await processPendingTransfer(db, transferId));
    } catch (error) {
      console.error("Pending wallet transfer recovery failed:", transferId, error.message);
    }
  }
  return results;
}

module.exports = { createAndProcessTransfer, processPendingTransfer, recoverPendingTransfers };
