const { db } = require("../config/firebase");

async function getPlayerDisplayName(player) {
  if (!player) return "Player";
  const playerId = String(player.telegramId || player.playerId || player.id || "");

  if (player.isSimulator === true) {
    if (!playerId) {
      return String(player.displayName || player.username || "Simulator").trim();
    }
    const accountSnapshot = await db.ref("simulators/" + playerId).once("value");
    const account = accountSnapshot.val() || {};
    return String(
      account.displayName || account.username ||
      player.displayName || player.username || "Simulator"
    ).trim();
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

const nameCache = new Map();
async function getCachedPlayerDisplayName(player) {
  const id = String((player && (player.telegramId || player.playerId || player.id)) || "");
  if (!id) return getPlayerDisplayName(player);
  const key = (player.isSimulator === true ? "s:" : "p:") + id;
  const hit = nameCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.value;
  const value = await getPlayerDisplayName(player);
  nameCache.set(key, { at: Date.now(), value });
  return value;
}

module.exports = { getPlayerDisplayName, getCachedPlayerDisplayName };
