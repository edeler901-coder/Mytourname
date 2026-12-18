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

function sameTransfer(record, transfer) {
  return !!(
    record &&
    String(record.senderId) === String(transfer.senderId) &&
    String(record.recipientId) === String(transfer.recipientId) &&
    Number(record.amount) === Number(transfer.amount)
  );
}

async function clearProcessingSession(db, transfer) {
  if (!transfer.requestId || !transfer.senderId) return;
  await db.ref("botSessions/" + String(transfer.senderId)).transaction(current => {
    if (!current || current.type !== "transfer" ||
        current.step !== "transferProcessing" ||
        current.transferRequestId !== transfer.requestId) return current;
    return null;
  });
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
  await clearProcessingSession(db, transfer);
  return finalRecord;
}

async function refundSender(db, transfer) {
  const result = await playerRef(db, transfer.senderId).transaction(player => {
    if (!player) return;
    player.transactions = player.transactions || {};
    const tx = player.transactions[transfer.transferId];
    if (!tx) return player;
    if (!matchesTransaction(tx, "transfer_sent", transfer.amount, transfer.recipientId)) return;
    if (tx.status === "refunded") return player;
    if (tx.status !== "pending") return player;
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

/*
 * Keep transactions scoped to each player's record. The bot has already
 * loaded these individual records during recipient verification; reading
 * them here also primes each RTDB transaction independently. Never transact
 * the entire /players branch: that subtree can be large and its transaction
 * callback may receive an empty initial snapshot, aborting every transfer.
 *
 * The pending transfer record plus per-player transaction markers make each
 * debit, credit, and refund independently retryable without applying it twice.
 */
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
      !Number.isSafeInteger(amount) || amount < 10) {
    return writeFinalState(db, transfer, "failed", { reason: "invalid_transfer_record" });
  }

  const senderRef = playerRef(db, senderId);
  const recipientRef = playerRef(db, recipientId);

  // Prime and verify both individual player records before either transaction.
  const [senderSnapshot, recipientSnapshot] = await Promise.all([
    senderRef.once("value"),
    recipientRef.once("value")
  ]);
  const senderBeforeDebit = senderSnapshot.val();
  const recipientBeforeCredit = recipientSnapshot.val();

  if (!senderBeforeDebit) {
    return writeFinalState(db, transfer, "failed", { reason: "sender_missing" });
  }

  const existingSent = senderBeforeDebit.transactions &&
    senderBeforeDebit.transactions[transferId];
  const existingReceived = recipientBeforeCredit && recipientBeforeCredit.transactions &&
    recipientBeforeCredit.transactions[transferId];

  if (existingSent && !matchesTransaction(existingSent, "transfer_sent", amount, recipientId)) {
    throw new Error("Sender transaction reference conflict; manual reconciliation required.");
  }
  if (existingReceived && !matchesTransaction(existingReceived, "transfer_received", amount, senderId)) {
    throw new Error("Recipient transaction reference conflict; manual reconciliation required.");
  }
  if (existingSent && existingSent.status === "refunded") {
    if (existingReceived) {
      throw new Error("Transfer has conflicting refund and recipient-credit records; manual reconciliation required.");
    }
    return writeFinalState(db, transfer, "refunded", { reason: "sender_already_refunded" });
  }
  if (!existingSent && existingReceived) {
    throw new Error("Recipient credit exists without a sender debit; manual reconciliation required.");
  }
  if (!recipientBeforeCredit) {
    if (existingSent && existingSent.status === "pending") {
      const refunded = await refundSender(db, transfer);
      if (!refunded) throw new Error("Recipient is missing and sender refund needs manual review.");
      return writeFinalState(db, transfer, "refunded", { reason: "recipient_missing" });
    }
    if (existingSent && existingSent.status === "completed") {
      throw new Error("Sender debit is completed but recipient is missing; manual reconciliation required.");
    }
    return writeFinalState(db, transfer, "failed", { reason: "recipient_missing" });
  }

  let debitReason = null;
  const debit = await senderRef.transaction(player => {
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
      createdAt: Number(transfer.createdAt) || Date.now()
    };
    return player;
  });

  if (!debit.committed) {
    if (debitReason === "insufficient_funds" || debitReason === "sender_missing") {
      return writeFinalState(db, transfer, "failed", { reason: debitReason });
    }
    throw new Error("Sender debit was not confirmed: " + (debitReason || "transaction_not_committed"));
  }

  let creditReason = null;
  const credit = await recipientRef.transaction(player => {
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
      createdAt: Number(transfer.createdAt) || Date.now()
    };
    return player;
  });

  if (!credit.committed) {
    if (!creditReason) {
      throw new Error("Recipient credit was not confirmed; transfer left pending for recovery.");
    }
    const refunded = await refundSender(db, transfer);
    if (!refunded) throw new Error("Recipient credit failed and sender refund needs manual review.");
    return writeFinalState(db, transfer, "refunded", { reason: creditReason });
  }

  const senderFinal = await senderRef.transaction(player => {
    if (!player || !player.transactions || !player.transactions[transferId]) return;
    const tx = player.transactions[transferId];
    if (!matchesTransaction(tx, "transfer_sent", amount, recipientId)) return;
    if (tx.status === "refunded") return;
    tx.status = "completed";
    tx.completedAt = tx.completedAt || Date.now();
    return player;
  });
  const finalSender = senderFinal.snapshot && senderFinal.snapshot.val();
  const finalTx = finalSender && finalSender.transactions && finalSender.transactions[transferId];
  if (!finalTx || finalTx.status !== "completed") {
    throw new Error("Recipient was credited but sender transfer finalization needs recovery.");
  }

  return writeFinalState(db, transfer, "completed");
}

async function createAndProcessTransfer(db, { senderId, recipientId, amount, requestId }) {
  senderId = String(senderId || "");
  recipientId = String(recipientId || "");
  amount = Number(amount);
  if (!senderId || !recipientId || senderId === recipientId ||
      !Number.isSafeInteger(amount) || amount < 10) {
    return { status: "failed", reason: "invalid_transfer_request" };
  }

  const transferId = requestId
    ? crypto.createHash("sha256").update(senderId + ":" + String(requestId)).digest("base64url").slice(0, 32)
    : crypto.randomBytes(18).toString("base64url");
  const transfer = {
    senderId, recipientId, amount, status: "pending",
    createdAt: Date.now(), transferId,
    requestId: requestId ? String(requestId) : null
  };

  try {
    const archived = (await db.ref(REFERENCES_PATH + "/" + transferId).once("value")).val();
    if (archived) {
      if (!sameTransfer(archived, transfer)) {
        return { transferId, status: "failed", reason: "idempotency_key_conflict" };
      }
      if (archived.status !== "pending") {
        await clearProcessingSession(db, { ...archived, transferId, requestId: transfer.requestId });
        return archived;
      }
    }

    const pendingRef = db.ref(PENDING_PATH + "/" + transferId);
    const reservation = await pendingRef.transaction(current => {
      if (current) return current;
      return transfer;
    });
    if (!reservation.committed) {
      const existing = reservation.snapshot && reservation.snapshot.val();
      if (!sameTransfer(existing, transfer)) {
        return { transferId, status: "failed", reason: "transfer_reference_conflict" };
      }
    }

    const reference = await db.ref(REFERENCES_PATH + "/" + transferId).transaction(current => {
      if (current) return sameTransfer(current, transfer) ? current : undefined;
      return transfer;
    });
    if (!reference.committed) {
      return { transferId, status: "failed", reason: "transfer_reference_conflict" };
    }

    return await processPendingTransfer(db, transferId);
  } catch (error) {
    console.error("Wallet transfer remains pending for recovery:", transferId, error.message);
    return { ...transfer, status: "pending", error: error.message };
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
