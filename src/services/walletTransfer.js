const crypto = require("crypto");

const PENDING_PATH = "pendingWalletTransfers";
const REFERENCES_PATH = "transferReferences";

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

/*
 * Sender and recipient records share /players as their nearest common RTDB
 * ancestor. A transaction at /players is required to move both balances as
 * one indivisible operation. This prioritizes wallet correctness over write
 * throughput because any concurrent player update can retry this transaction.
 */
async function moveFundsAtomically(db, transfer) {
  let reason = null;
  const { senderId, recipientId, transferId } = transfer;
  const amount = Number(transfer.amount);
  const playersRef = db.ref("players");

  // Prime the RTDB cache; an initial null transaction callback must not abort
  // before the server has supplied the current players subtree.
  const initial = (await playersRef.once("value")).val();
  if (!initial || typeof initial !== "object") {
    return { result: { committed: false }, reason: "players_snapshot_empty" };
  }

  const result = await playersRef.transaction(players => {
    reason = null;
    if (!players || typeof players !== "object") {
      reason = "players_transaction_snapshot_empty";
      return;
    }

    const sender = players[senderId];
    if (!sender || typeof sender !== "object") {
      reason = "sender_missing";
      return;
    }
    sender.transactions = sender.transactions || {};
    const sent = sender.transactions[transferId];
    if (sent && !matchesTransaction(sent, "transfer_sent", amount, recipientId)) {
      reason = "sender_transaction_conflict";
      return;
    }
    if (sent && sent.status === "refunded") {
      reason = "already_refunded";
      return;
    }
    const recipient = players[recipientId];
    if (!recipient || typeof recipient !== "object") {
      // Legacy sequential transfers may already have debited Main. Refund
      // only a matching pending debit, atomically, when its recipient is gone.
      if (sent && sent.status === "pending") {
        sender.balance = Number(sender.balance || 0) + amount;
        sent.status = "refunded";
        sent.refundedAt = Date.now();
        reason = "refunded_recipient_missing";
        return players;
      }
      reason = sent && sent.status === "completed" ? "completed_sender_missing_recipient" : "recipient_missing";
      return;
    }
    recipient.transactions = recipient.transactions || {};
    const received = recipient.transactions[transferId];

    if (sent && !matchesTransaction(sent, "transfer_sent", amount, recipientId)) {
      reason = "sender_transaction_conflict";
      return;
    }
    if (received && !matchesTransaction(received, "transfer_received", amount, senderId)) {
      reason = "recipient_transaction_conflict";
      return;
    }
    if (sent && sent.status === "refunded") {
      reason = received ? "conflicting_refund_and_credit" : "already_refunded";
      return;
    }
    if (!sent && received) {
      reason = "recipient_credit_without_sender_debit";
      return;
    }
    if (sent && sent.status !== "pending" && sent.status !== "completed") {
      reason = "invalid_sender_transaction_state";
      return;
    }

    const now = Date.now();
    const createdAt = Number(transfer.createdAt) || now;
    if (!sent) {
      const balance = Number(sender.balance);
      if (!Number.isFinite(balance) || balance < amount) {
        reason = "insufficient_funds";
        return;
      }
      const bonusBalance = Number(recipient.bonusBalance || 0);
      if (!Number.isFinite(bonusBalance)) {
        reason = "invalid_recipient_bonus_balance";
        return;
      }

      sender.balance = balance - amount;
      recipient.bonusBalance = bonusBalance + amount;
      sender.transactions[transferId] = {
        type: "transfer_sent", amount, to: recipientId,
        status: "completed", createdAt, completedAt: now
      };
      recipient.transactions[transferId] = {
        type: "transfer_received", amount, from: senderId,
        status: "completed", createdAt, completedAt: now
      };
      return players;
    }

    // Recover old transfers that debited Main before this atomic version.
    // A pending sender record is evidence of that debit; credit only if the
    // matching recipient transaction does not already exist.
    if (!received) {
      if (sent.status === "completed") {
        reason = "completed_sender_missing_recipient_credit";
        return;
      }
      const bonusBalance = Number(recipient.bonusBalance || 0);
      if (!Number.isFinite(bonusBalance)) {
        if (sent.status === "pending") {
          sender.balance = Number(sender.balance || 0) + amount;
          sent.status = "refunded";
          sent.refundedAt = now;
          reason = "refunded_invalid_recipient_bonus_balance";
          return players;
        }
        reason = "invalid_recipient_bonus_balance";
        return;
      }
      recipient.bonusBalance = bonusBalance + amount;
      recipient.transactions[transferId] = {
        type: "transfer_received", amount, from: senderId,
        status: "completed", createdAt, completedAt: now
      };
    }

    if (sent.status === "pending") {
      sent.status = "completed";
      sent.completedAt = sent.completedAt || now;
    }
    return players;
  });

  return { result, reason };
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
    return writeFinalState(db, transfer, "failed", { reason: "invalid_transfer_record" });
  }

  const { result, reason } = await moveFundsAtomically(db, {
    ...transfer, senderId, recipientId, amount, transferId
  });

  if (result.committed && reason === "refunded_recipient_missing") {
    return writeFinalState(db, transfer, "refunded", { reason: "recipient_missing" });
  }
  if (result.committed && reason === "refunded_invalid_recipient_bonus_balance") {
    return writeFinalState(db, transfer, "refunded", { reason: "invalid_recipient_bonus_balance" });
  }

  if (!result.committed) {
    if (["insufficient_funds", "sender_missing", "recipient_missing", "invalid_transfer_record"].includes(reason)) {
      return writeFinalState(db, transfer, "failed", { reason });
    }
    if (reason === "already_refunded") {
      return writeFinalState(db, transfer, "refunded", { reason });
    }
    throw new Error("Transfer requires reconciliation: " + (reason || "transaction_not_committed"));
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

  // Telegram message IDs make retries of the same update resolve to the same
  // durable transfer. Calls without a request ID retain a random unique ID.
  const transferId = requestId
    ? crypto.createHash("sha256").update(senderId + ":" + String(requestId)).digest("base64url").slice(0, 32)
    : crypto.randomBytes(18).toString("base64url");
  const transfer = {
    senderId, recipientId, amount, status: "pending", createdAt: Date.now(), transferId,
    requestId: requestId ? String(requestId) : null
  };

  let archived;
  try {
    archived = (await db.ref(REFERENCES_PATH + "/" + transferId).once("value")).val();
    if (archived) {
      if (!sameTransfer(archived, transfer)) {
        return { transferId, status: "failed", reason: "idempotency_key_conflict" };
      }
      if (archived.status !== "pending") {
        await clearProcessingSession(db, { ...archived, transferId, requestId: String(requestId || "") });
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
  } catch (error) {
    throw error;
  }

  try {
    await db.ref(REFERENCES_PATH + "/" + transferId).transaction(current => current || transfer);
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
