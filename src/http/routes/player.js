const express = require("express");
const { requireTelegramAuth } = require("../middleware/telegramAuth");

const router = express.Router();

function safeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

router.get("/profile", requireTelegramAuth, async (req, res) => {
  const account = req.playerAccount;
  return res.json({
    success: true,
    player: {
      id: String(req.telegramUser.id),
      displayName: account.displayName ||
        (req.telegramUser.username
          ? "@" + String(req.telegramUser.username).replace(/^@/, "")
          : String(req.telegramUser.first_name || "Player")),
      username: account.username || req.telegramUser.username || null,
      balance: safeNumber(account.balance),
      bonusBalance: safeNumber(account.bonusBalance),
      gamesPlayed: safeNumber(account.gamesPlayed),
      gamesWon: safeNumber(account.gamesWon)
    }
  });
});

router.get("/balance", requireTelegramAuth, async (req, res) => {
  return res.json({
    success: true,
    balance: safeNumber(req.playerAccount.balance),
    bonusBalance: safeNumber(req.playerAccount.bonusBalance)
  });
});

module.exports = router;
