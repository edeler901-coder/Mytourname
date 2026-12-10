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

router.get("/api/player/profile", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);
    const account = req.playerAccount;
    if (!account) return res.status(404).json({ success:false, error:"Player account not found." });

    const displayName = await getPlayerDisplayName({
      telegramId,
      displayName: account.displayName,
      username: account.username,
      firstName: req.telegramUser.first_name
    });
    const phone = String(account.phoneNumber || "").replace(/\D/g, "");
    const phoneVerified = account.phoneVerified === true && phone.length >= 4;
    const changedAt = Number(account.displayNameChangedAt || 0);
    return res.json({
      success:true,
      telegramId,
      displayName,
      phoneVerified,
      maskedPhone: phone.length >= 4 ? "•••• " + phone.slice(-4) : "",
      balance: Number(account.balance || 0),
      bonusBalance: Number(account.bonusBalance || 0),
      gamesPlayed: Number(account.gamesPlayed || 0),
      gamesWon: Number(account.gamesWon || 0),
      canChangeNameAt: changedAt ? changedAt + 48 * 60 * 60 * 1000 : 0
    });
  } catch (error) {
    console.error("Player profile lookup failed:", error);
    return res.status(500).json({ success:false, error:"Unable to load profile." });
  }
});

// Update display name; successful changes are limited to once every 48 hours.

router.post("/api/player/profile/name", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);
    const displayName = String(req.body && req.body.displayName || "").trim();
    if (displayName.length < 3 || displayName.length > 7 || /[\u0000-\u001f\u007f]/.test(displayName)) {
      return res.status(400).json({ success:false, error:"Display name must be 3–7 characters." });
    }

    const accountRef = db.ref("players/" + telegramId);
    let rejection = null;
    const now = Date.now();
    const result = await accountRef.transaction(account => {
      rejection = null;
      // Firebase Admin transactions may first invoke the updater with a
      // null local value even when the account exists remotely. Return null
      // to let RTDB retry with the current server value; undefined aborts.
      if (!account) {
        rejection = "Player account not found.";
        return null;
      }
      const previousName = String(account.displayName || "").trim();
      if (previousName.replace(/\s+\d{4}$/, "") === displayName) return account;
      const changedAt = Number(account.displayNameChangedAt || 0);
      if (changedAt && now < changedAt + 48 * 60 * 60 * 1000) {
        rejection = "You can change your display name once every 48 hours.";
        return;
      }
      account.displayName = displayName;
      account.displayNameChangedAt = now;
      return account;
    });

    if (rejection) {
      return res.status(rejection === "Player account not found." ? 404 : 429)
        .json({ success:false, error:rejection });
    }
    if (!result.committed && !result.snapshot.exists()) {
      return res.status(404).json({ success:false, error:"Player account not found." });
    }
    const updated = result.snapshot.val() || {};
    const fullName = await getPlayerDisplayName({
      telegramId,
      displayName: updated.displayName,
      username: updated.username
    });
    return res.json({ success:true, displayName:fullName });
  } catch (error) {
    console.error("Player display name update failed:", error);
    return res.status(500).json({ success:false, error:"Unable to update display name." });
  }
});

// Player wallet

router.get("/api/player/balance", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);

    const snapshot = await db
      .ref(`players/${telegramId}/balance`)
      .once("value");

    const [balanceSnapshot, bonusBalanceSnapshot] = await Promise.all([
      db.ref(`players/${telegramId}/balance`).once("value"),
      db.ref(`players/${telegramId}/bonusBalance`).once("value")
    ]);

    const balance = balanceSnapshot.val();
    const bonusBalance = bonusBalanceSnapshot.val();

    res.json({
      success: true,
      balance: Number.isFinite(balance) ? balance : 0,
      bonusBalance: Number.isFinite(bonusBalance) ? bonusBalance : 0
    });

  } catch (error) {
    console.error("Wallet error:", error);

    res.status(500).json({
      error: "Unable to load wallet balance."
    });
  }
});

// Authenticated player's completed match history.

router.get("/api/player/history", requireTelegramAuth, async (req, res) => {
  try {
    const playerId = String(req.telegramUser.id);
    const accountSnapshot = await db.ref("players/" + playerId).once("value");
    const account = accountSnapshot.val();
    if (!account) return res.status(404).json({ success: false, error: "Player account not found." });

    const results = Object.values(account.matchResults || {})
      .filter(item => item && item.matchId && item.tournamentDate)
      .sort((a, b) => Number(b.completedAt || 0) - Number(a.completedAt || 0))
      .slice(0, 50);

    const history = await Promise.all(results.map(async item => {
      const matchSnapshot = await db.ref(
        "tournaments/" + item.tournamentDate + "/matches/" + item.matchId
      ).once("value");
      const match = matchSnapshot.val() || {};
      const winnerId = match.winner ? String(match.winner.telegramId) : null;
      return {
        tournamentDate: item.tournamentDate,
        matchId: item.matchId,
        roundLabel: match.roundLabel || (match.groupNumber ? "GROUP " + match.groupNumber : "Tournament Match"),
        matchNumber: match.matchNumber || match.groupNumber || null,
        result: item.result,
        status: match.status || "completed",
        isWinner: winnerId === playerId,
        completedAt: Number(item.completedAt || match.completedAt || 0)
      };
    }));

    return res.json({
      success: true,
      gamesPlayed: Number(account.gamesPlayed || 0),
      gamesWon: Number(account.gamesWon || 0),
      history
    });
  } catch (error) {
    console.error("Player history lookup failed:", error);
    return res.status(500).json({ success: false, error: "Unable to load match history." });
  }
});

// Get the authenticated player's tournament assignment

router.get("/api/player/assignment", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);

    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Addis_Ababa",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date());

    const date = {};
    parts.forEach(part => {
      date[part.type] = part.value;
    });

    const tournamentDate =
      `${date.year}-${date.month}-${date.day}`;

    const snapshot = await db
      .ref(`tournaments/${tournamentDate}/playerAssignments/${telegramId}`)
      .once("value");

    if (!snapshot.exists()) {
      return res.json({
        success: true,
        assigned: false,
        message: "No group assignment found yet."
      });
    }

    const assignment = snapshot.val();
    const matchSnapshot = assignment.matchId
      ? await db.ref(
          `tournaments/${tournamentDate}/matches/${assignment.matchId}`
        ).once("value")
      : null;
    const match = matchSnapshot ? matchSnapshot.val() : null;

    return res.json({
      success: true,
      assigned: true,
      assignment,
      matchStatus: match ? match.status : "scheduled"
    });

  } catch (error) {
    console.error("Assignment lookup error:", error);

    return res.status(500).json({
      error: "Unable to load tournament assignment."
    });
  }
});


/* =====================================
   BINGO GAME ROOM API
===================================== */

  return router;
}

module.exports = { createRoutes };
