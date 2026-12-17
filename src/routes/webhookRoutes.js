const express = require("express");

function createRoutes(dependencies) {
  const {
    db,
    getPlayerDisplayName,
    requireTelegramAuth,
    ENTRY_FEE,
    TOTAL_GROUPS,
    PRIZE_SPLIT,
    getCurrentTournamentDate,
    getPlayerMatch,
    getLatestCompletedPlayerMatch,
    getMatchState,
    getBoardSelectionState,
    selectBoard,
    getPlayerCard,
    setPlayerMark,
    claimWinner,
    parseIncomingPaymentSms
  } = dependencies;
  const router = express.Router();

router.post(["/api/sms/incoming", "/api/sms/incoming/:secret"], async (req, res) => {
  try {
    const expectedSecret = process.env.SMS_FORWARDER_SECRET;
    const suppliedSecret = req.params.secret || req.get("x-forwarder-secret");
    if (!expectedSecret || !suppliedSecret || suppliedSecret !== expectedSecret) {
      return res.status(401).json({ success: false, error: "Unauthorized forwarder." });
    }

    const message = req.body && (req.body.message || req.body.text || req.body.sms);
    const now = Date.now();

    // Some forwarder apps send a connection test without an SMS body.
    if (typeof message !== "string" || !message.trim()) {
      return res.json({ success: true, received: false, ping: true, message: "Webhook connection successful." });
    }

    // Save the original SMS first so a parser mismatch never loses the message.
    const rawRef = db.ref("incomingPaymentSmsRaw").push();
    await rawRef.set({
      message: message.trim(),
      receivedAt: now,
      status: "received"
    });

    const parsed = parseIncomingPaymentSms(message);
    if (!parsed) {
      await rawRef.update({ status: "pending_parse" });
      return res.status(202).json({ success: true, received: true, parsed: false, message: "SMS received and saved for parsing." });
    }

    const transactionTime = parsed.transactionTime || now;
    if (transactionTime > now + 5 * 60 * 1000) {
      await rawRef.update({ status: "invalid_future_date", transactionId: parsed.transactionId });
      return res.status(202).json({ success: true, received: true, parsed: false, message: "SMS saved; date needs review." });
    }
    if (now - transactionTime > 72 * 60 * 60 * 1000) {
      await rawRef.update({ status: "expired", transactionId: parsed.transactionId });
      return res.status(202).json({ success: true, received: true, parsed: false, message: "SMS saved but payment is older than 72 hours." });
    }

    const safeId = parsed.transactionId.replace(/[^A-Z0-9_-]/g, "");
    const paymentRef = db.ref("incomingPaymentSms/" + safeId);
    const saved = await paymentRef.transaction(current => {
      if (current) return;
      return {
        transactionId: parsed.transactionId,
        provider: parsed.provider,
        amount: parsed.amount,
        transactionTime,
        senderName: parsed.senderName || null,
        senderPhone: parsed.senderPhone || null,
        receiptPhone: parsed.receiptPhone || null,
        rawRecordKey: rawRef.key,
        receivedAt: now,
        status: "available"
      };
    });

    if (!saved.committed) {
      const existing = saved.snapshot.val() || {};
      await rawRef.update({ status: "duplicate", transactionId: parsed.transactionId });
      if (existing.transactionId === parsed.transactionId &&
          Number(existing.amount) === parsed.amount &&
          existing.status !== "available") {
        return res.status(200).json({ success: true, received: true, duplicate: true, message: "SMS received; transaction was already claimed." });
      }
      return res.status(200).json({ success: true, received: true, duplicate: true, message: "SMS received; transaction ID already exists." });
    }

    await rawRef.update({ status: "parsed", transactionId: parsed.transactionId });
    return res.json({ success: true, received: true, parsed: true, transactionId: parsed.transactionId });
  } catch (error) {
    console.error("Incoming SMS processing failed:", error.message);
    return res.status(500).json({ success: false, error: "Unable to receive incoming SMS." });
  }
});

  return router;
}

module.exports = { createRoutes };
