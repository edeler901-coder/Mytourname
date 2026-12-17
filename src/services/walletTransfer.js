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

/*
 * Both balances live below /players. A transaction at that common ancestor is
 * required to debit one player and credit another as one indivisible operation.
 * This deliberately favors correctness over write throughput; RTDB retries the
 * transaction if any concurrent player update changes the subtree.
 */
async function moveFundsAtomically(db, transfer) {
  let reason = null;
  const { senderId, recipientId, transferId } = transfer;
  const amount = Number(transfer.amount);

  const playersRef = db.ref("players");

  // Prime the RTDB client cache before starting the transaction. Firebase may
  // first invoke a transaction updater with null when this path is not cached;
  // returning undefined at that point aborts before the server value is fetched.
  const playersSnapshot = await playersRef.once("value");
  const initialPlayers = playersSnapshot.val();
  if (!initialPlayers || typeof initialPlayers !== "object") {
    return { result: { committed: false }, reason: "players_snapshot_empty" };
  }

  const result = await playersRef.transaction(players => {
    reason = null;
    if (!players || typeof players !== "object") {
      reason = "players_transaction_snapshot_empty";
      return;
    }

    const sender = players[senderId];
    const recipient = players[recipientId];
    if (!sender || typeof sender !== "object") {
      reason = "sender_missing";
      return;
    }
    if (!recipient || typeof recipient !== "object") {
      reason = "recipient_missing";
      return;
    }

    sender.transactions = sender.transactions || {};
    recipient.transactions = recipient.transactions || {};
    const sent = sender.transactions[transferId];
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
      const createdAt = Number(transfer.createdAt) || Date.now();
      sender.transactions[transferId] = {
        type: "transfer_sent",
        amount,
        to: recipientId,
        status: "completed",
        createdAt,
        completedAt: Date.now()
      };
      recipient.transactions[transferId] = {
        type: "transfer_received",
        amount,
        from: senderId,
        status: "completed",
        createdAt,
        completedAt: Date.now()
      };
      return players;
    }

    // Recover a legacy transfer whose sender debit committed before this
    // version deployed. Credit and final sender state now commit together.
    if (!received) {
      if (sent.status === "completed") {
        reason = "completed_sender_missing_recipient_credit";
        return;
      }
      const bonusBalance = Number(recipient.bonusBalance || 0);
      if (!Number.isFinite(bonusBalance)) {
        reason = "invalid_recipient_bonus_balance";
        return;
      }
      recipient.bonusBalance = bonusBalance + amount;
      recipient.transactions[transferId] = {
        type: "transfer_received",
        amount,
        from: senderId,
        status: "completed",
        createdAt: Number(transfer.createdAt) || Date.now(),
        completedAt: Date.now()
      };
    }

    sent.status = "completed";
    sent.completedAt = sent.completedAt || Date.now();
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
    ...transfer,
    senderId,
    recipientId,
    amount,
    transferId
  });

  if (!result.committed) {
    if (reason === "insufficient_funds" || reason === "sender_missing" ||
        reason === "recipient_missing" || reason === "invalid_transfer_record") {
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

  // The Telegram update identifier makes retries of the same submitted amount
  // resolve to one durable transfer reference.
  const transferId = requestId
    ? crypto.createHash("sha256").update(senderId + ":" + String(requestId)).digest("base64url").slice(0, 32)
    : crypto.randomBytes(18).toString("base64url");

  const transfer = {
    senderId,
    recipientId,
    amount,
    status: "pending",
    createdAt: Date.now(),
    transferId
  };

  const archived = (await db.ref(REFERENCES_PATH + "/" + transferId).once("value")).val();
  if (archived) {
    if (!sameTransfer(archived, transfer)) {
      return { transferId, status: "failed", reason: "idempotency_key_conflict" };
    }
    if (archived.status !== "pending") return archived;
  }

  const reservation = await db.ref(PENDING_PATH + "/" + transferId).transaction(current => {
    if (current) {
      if (sameTransfer(current, transfer)) return current;
      return;
    }
    return transfer;
  });
  if (!reservation.committed) {
    return { transferId, status: "failed", reason: "transfer_reference_conflict" };
  }

  await db.ref(REFERENCES_PATH + "/" + transferId).transaction(current => {
    if (current) return current;
    return transfer;
  });

  try {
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
