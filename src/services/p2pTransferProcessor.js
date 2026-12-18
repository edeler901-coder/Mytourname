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

function transferIdFor(senderId, requestId) {
  return crypto
    .createHash("sha256")
    .update(String(senderId) + ":" + String(requestId))
    .digest("hex")
    .slice(0, 32);
}

function sameRequest(record, senderId, recipientId, amount, requestId) {
  return !!record &&
    String(record.senderId) === String(senderId) &&
    String(record.recipientId) === String(recipientId) &&
    Number(record.amount) === Number(amount) &&
    String(record.requestId) === String(requestId);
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
    if (!player) return;
    player.transactions = player.transactions || {};
    const tx = player.transactions[transfer.transferId];
    if (!tx) return;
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

  if (!senderId || !recipientId || senderId === recipientId ||
      !Number.isSafeInteger(amount) || amount < 10 ||
      !transfer.requestId) {
    return writeFinalState(db, transfer, "failed", { reason: "invalid_transfer_record" });
  }

  const senderBeforeDebit = (await playerRef(db, senderId)
    .child("transactions/" + transferId).once("value")).val();

  if (senderBeforeDebit &&
      matchesTransaction(senderBeforeDebit, "transfer_sent", amount, recipientId) &&
      senderBeforeDebit.status === "refunded") {
    const recipientTx = (await playerRef(db, recipientId)
      .child("transactions/" + transferId).once("value")).val();
    if (recipientTx && matchesTransaction(recipientTx, "transfer_received", amount, senderId)) {
      throw new Error("Conflicting refund and recipient-credit records; manual reconciliation required.");
    }
    return writeFinalState(db, transfer, "refunded", { reason: "sender_already_refunded" });
  }

  let debitReason = null;
  const debit = await playerRef(db, senderId).transaction(player => {
    debitReason = null;
    if (!player) {
      debitReason = "sender_missing";
      return;
    }

    player.transactions = player.transactions || {};
    const existing = player.transactions[transferId];
    if (existing) {
      if (matchesTransaction(existing, "transfer_sent", amount, recipientId) &&
          (existing.status === "pending" || existing.status === "completed")) return player;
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
      requestId: String(transfer.requestId),
      createdAt: Number(transfer.createdAt) || Date.now()
    };
    return player;
  });

  if (!debit.committed) {
    if (debitReason === "insufficient_funds" || debitReason === "sender_missing") {
      return writeFinalState(db, transfer, "failed", { reason: debitReason });
    }
    throw new Error("Sender debit was not confirmed: " + (debitReason || "unknown reason"));
  }

  let creditReason = null;
  const credit = await playerRef(db, recipientId).transaction(player => {
    creditReason = null;
    if (!player) {
      creditReason = "recipient_missing";
      return;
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
      requestId: String(transfer.requestId),
      createdAt: Number(transfer.createdAt) || Date.now()
    };
    return player;
  });

  if (!credit.committed) {
    if (creditReason !== "recipient_missing" &&
        creditReason !== "recipient_transaction_conflict" &&
        creditReason !== "invalid_recipient_bonus_balance") {
      throw new Error("Recipient credit was not confirmed; transfer remains pending.");
    }

    const refunded = await refundSender(db, transfer);
    if (!refunded) throw new Error("Recipient credit failed and sender refund needs manual review.");
    return writeFinalState(db, transfer, "refunded", {
      reason: creditReason || "recipient_credit_rejected"
    });
  }

  const senderFinal = await playerRef(db, senderId).transaction(player => {
    if (!player || !player.transactions || !player.transactions[transferId]) return;
    const tx = player.transactions[transferId];
    if (!matchesTransaction(tx, "transfer_sent", amount, recipientId)) return;
    if (tx.status === "refunded") return;
    if (tx.status === "pending") {
      tx.status = "completed";
      tx.completedAt = Date.now();
    }
    return player;
  });

  const finalSender = senderFinal.snapshot && senderFinal.snapshot.val();
  const finalTx = finalSender && finalSender.transactions && finalSender.transactions[transferId];
  if (!finalTx || finalTx.status !== "completed") {
    throw new Error("Recipient was credited but sender finalization needs recovery.");
  }

  return writeFinalState(db, transfer, "completed");
}

async function createAndProcessTransfer(db, { senderId, recipientId, amount, requestId }) {
  const from = String(senderId || "");
  const to = String(recipientId || "");
  const value = Number(amount);
  const request = String(requestId || "");

  if (!from || !to || from === to || !Number.isSafeInteger(value) || value < 10 ||
      !request || request.length > 200) {
    return { status: "failed", reason: "invalid_transfer_request" };
  }

  const transferId = transferIdFor(from, request);
  const referenceRef = db.ref(REFERENCES_PATH + "/" + transferId);
  const previous = (await referenceRef.once("value")).val();
  if (previous) {
    if (!sameRequest(previous, from, to, value, request)) {
      return { transferId, status: "failed", reason: "request_id_conflict" };
    }
    if (previous.status === "completed" || previous.status === "refunded" ||
        previous.status === "failed") return previous;
  }

  const transfer = {
    senderId: from,
    recipientId: to,
    amount: value,
    requestId: request,
    status: "pending",
    createdAt: previous && previous.createdAt || Date.now()
  };

  const pendingRef = db.ref(PENDING_PATH + "/" + transferId);
  const reservation = await pendingRef.transaction(current => {
    if (current) {
      if (sameRequest(current, from, to, value, request)) return current;
      return;
    }
    return transfer;
  });

  if (!reservation.committed ||
      !sameRequest(reservation.snapshot.val(), from, to, value, request)) {
    return { transferId, status: "failed", reason: "request_id_conflict" };
  }

  try {
    await referenceRef.transaction(current => {
      if (current && !sameRequest(current, from, to, value, request)) return;
      if (current && ["completed", "refunded", "failed"].includes(current.status)) return current;
      return { ...transfer, transferId };
    });
    return await processPendingTransfer(db, transferId);
  } catch (error) {
    console.error("P2P transfer remains pending for recovery:", transferId, error.message);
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
      console.error("Pending P2P transfer recovery failed:", transferId, error.message);
    }
  }
  return results;
}

module.exports = {
  createAndProcessTransfer,
  processPendingTransfer,
  recoverPendingTransfers
};
