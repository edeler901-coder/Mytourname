const crypto = require("crypto");
const { getAccount } = require("../../domain/accounts/accounts");

function verifyTelegramInitData(initData) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || typeof initData !== "string" || !initData) return null;

  try {
    const params = new URLSearchParams(initData);
    const receivedHash = params.get("hash");
    if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return null;

    params.delete("hash");
    const dataCheckString = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => key + "=" + value)
      .join("\n");

    const secretKey = crypto
      .createHmac("sha256", "WebAppData")
      .update(botToken)
      .digest();

    const calculatedHash = crypto
      .createHmac("sha256", secretKey)
      .update(dataCheckString)
      .digest("hex");

    const received = Buffer.from(receivedHash, "hex");
    const calculated = Buffer.from(calculatedHash, "hex");
    if (received.length !== calculated.length ||
        !crypto.timingSafeEqual(received, calculated)) return null;

    const authDate = Number(params.get("auth_date"));
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(authDate) || authDate > now + 30 || now - authDate > 86400) {
      return null;
    }

    const rawUser = params.get("user");
    if (!rawUser) return null;
    const user = JSON.parse(rawUser);
    if (!user || !Number.isSafeInteger(Number(user.id)) || Number(user.id) <= 0) return null;

    return user;
  } catch {
    return null;
  }
}

async function requireTelegramAuth(req, res, next) {
  const user = verifyTelegramInitData(req.get("x-telegram-init-data"));
  if (!user) {
    return res.status(401).json({ success: false, error: "Telegram authentication failed." });
  }

  try {
    const player = await getAccount("player", String(user.id));
    if (!player || player.phoneVerified !== true || !player.phoneNumber) {
      return res.status(403).json({
        success: false,
        error: "Phone verification is required before using Bingo Champions."
      });
    }

    req.telegramUser = user;
    req.playerAccount = player;
    return next();
  } catch (error) {
    console.error("Telegram account verification failed:", error);
    return res.status(503).json({
      success: false,
      error: "Unable to verify your player account. Please try again."
    });
  }
}

module.exports = { verifyTelegramInitData, requireTelegramAuth };
