const crypto = require("crypto");
const { db } = require("../config/firebase");

async function getPlayerDisplayName(player) {
  if (!player) return "Player";
  const playerId = String(player.telegramId || player.playerId || player.id || "");

  if (player.isSimulator === true) {
    if (!playerId) return player.displayName || "Simulator";
    const accountRef = db.ref("simulators/" + playerId);
    await accountRef.transaction(account => {
      if (!account || account.isSimulator !== true || account.accountType !== "simulator") {
        return account;
      }
      const number = Number(account.simulatorNumber);
      if (Number.isInteger(number) && number >= 1000 && number <= 9999) return account;
      account.simulatorNumber = crypto.randomInt(1000, 10000);
      return account;
    });
    const accountSnapshot = await accountRef.once("value");
    const account = accountSnapshot.val() || {};
    const number = Number(account.simulatorNumber);
    const baseName = String(
      account.displayName || account.username ||
      player.displayName || player.username || "Simulator"
    ).trim().replace(/\s+\d{4}$/, "");
    return Number.isInteger(number) && number >= 1000 && number <= 9999
      ? baseName + " " + String(number).padStart(4, "0")
      : baseName;
  }

  if (playerId) {
    const profileSnapshot = await db.ref("players/" + playerId).once("value");
    const profile = profileSnapshot.val() || {};
    const registeredName = String(
      profile.displayName || player.displayName ||
      (profile.username ? "@" + String(profile.username).replace(/^@/, "") : null) ||
      (player.username ? "@" + String(player.username).replace(/^@/, "") : null) ||
      profile.firstName || profile.first_name || player.firstName || player.first_name || "Player"
    ).trim();

    const phoneNumber = String(profile.phoneNumber || "").replace(/\D/g, "");
    if (profile.phoneVerified === true && phoneNumber.length >= 4) {
      const baseName = registeredName.replace(/\s+\d{4}$/, "").trim();
      return baseName + " " + phoneNumber.slice(-4);
    }
    return registeredName;
  }

  return String(player.displayName || player.firstName || player.first_name || "Player");
}

module.exports = { getPlayerDisplayName };
