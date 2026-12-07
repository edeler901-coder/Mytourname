const crypto = require("crypto");
const express = require("express");

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const DEVICE_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function safeDeviceName(value) {
  const name = String(value || "Android phone").trim().replace(/[<>\x00-\x1f]/g, "").slice(0, 60);
  return name || "Android phone";
}

function createPhoneReadOnlyRoutes({ db, requireTelegramAuth }) {
  const router = express.Router();

  router.post("/api/phone-link/challenge", requireTelegramAuth, async (req, res) => {
    try {
      const challengeId = crypto.randomBytes(16).toString("hex");
      const code = crypto.randomBytes(5).toString("hex").toUpperCase();
      const now = Date.now();
      await db.ref("phoneLinkChallenges/" + challengeId).set({
        playerId: String(req.telegramUser.id),
        codeHash: sha256(code),
        createdAt: now,
        expiresAt: now + CHALLENGE_TTL_MS,
        consumedAt: null
      });
      console.info("Phone link challenge created:", challengeId);
      res.set("Cache-Control", "no-store");
      return res.status(201).json({
        success: true,
        pairingCode: challengeId + "." + code,
        expiresAt: now + CHALLENGE_TTL_MS
      });
    } catch (error) {
      console.error("Phone link challenge creation failed:", error);
      return res.status(503).json({ success: false, error: "Unable to create a phone link code." });
    }
  });

  router.get("/api/phone-link/devices", requireTelegramAuth, async (req, res) => {
    try {
      const snapshot = await db.ref("phoneLinkedDevices")
        .orderByChild("playerId").equalTo(String(req.telegramUser.id)).once("value");
      const devices = Object.entries(snapshot.val() || {})
        .filter(([, item]) => item && item.revoked !== true && Number(item.expiresAt) > Date.now())
        .map(([id, item]) => ({
          id,
          deviceName: item.deviceName || "Android phone",
          linkedAt: item.createdAt,
          expiresAt: item.expiresAt
        }));
      res.set("Cache-Control", "no-store");
      return res.json({ success: true, devices });
    } catch (error) {
      console.error("Phone link device lookup failed:", error);
      return res.status(503).json({ success: false, error: "Unable to load linked phones." });
    }
  });

  router.post("/api/phone-link/revoke", requireTelegramAuth, async (req, res) => {
    const deviceId = String(req.body && req.body.deviceId || "");
    if (!/^[a-f0-9]{64}$/.test(deviceId)) {
      return res.status(400).json({ success: false, error: "Invalid linked phone." });
    }
    try {
      const ref = db.ref("phoneLinkedDevices/" + deviceId);
      const result = await ref.transaction(current => {
        if (!current || String(current.playerId) !== String(req.telegramUser.id)) return;
        return { ...current, revoked: true, revokedAt: Date.now() };
      });
      if (!result.committed) {
        return res.status(404).json({ success: false, error: "Linked phone not found." });
      }
      return res.json({ success: true });
    } catch (error) {
      console.error("Phone link revocation failed:", error);
      return res.status(503).json({ success: false, error: "Unable to revoke this phone." });
    }
  });

  router.post("/api/phone-link/redeem", async (req, res) => {
    const pairingCode = String(req.body && req.body.pairingCode || "").replace(/\s+/g, "").toUpperCase();
    const match = pairingCode.match(/^([a-f0-9]{32})\.([a-f0-9]{10})$/i);
    if (!match) return res.status(400).json({ success: false, error: "Invalid or expired link code." });

    const challengeId = match[1].toLowerCase();
    const suppliedHash = sha256(match[2]);
    const challengeRef = db.ref("phoneLinkChallenges/" + challengeId);
    const now = Date.now();
    try {
      const consumed = await challengeRef.transaction(current => {
        // RTDB may first invoke the updater with its empty local cache (null).
        // Returning undefined aborts immediately, before it reads the server value.
        // Return null so RTDB can compare against the server and retry with the
        // actual challenge if one exists; a genuinely missing challenge stays null.
        if (current === null) return null;
        if (current.consumedAt || Number(current.expiresAt) <= now ||
            current.codeHash !== suppliedHash || !current.playerId) return;
        return { ...current, consumedAt: now };
      });
      if (!consumed.committed || !consumed.snapshot.val()) {
        const current = (await challengeRef.once("value")).val();
        const reason = !current ? "missing" : current.consumedAt ? "used" :
          Number(current.expiresAt) <= now ? "expired" :
          current.codeHash !== suppliedHash ? "hash_mismatch" :
          !current.playerId ? "missing_player" : "transaction_not_committed";
        console.warn("Phone link redemption rejected:", { challengeId, reason });
        return res.status(401).json({ success: false, error: "Invalid, expired, or already used link code." });
      }
      console.info("Phone link challenge redeemed:", challengeId);

      const challenge = consumed.snapshot.val();
      const accessToken = crypto.randomBytes(32).toString("base64url");
      const tokenHash = sha256(accessToken);
      const createdAt = Date.now();
      const expiresAt = createdAt + DEVICE_TOKEN_TTL_MS;
      await db.ref("phoneLinkedDevices/" + tokenHash).set({
        playerId: String(challenge.playerId),
        deviceName: safeDeviceName(req.body && req.body.deviceName),
        createdAt,
        expiresAt,
        revoked: false,
        scope: "player:read"
      });
      await challengeRef.remove();
      res.set("Cache-Control", "no-store");
      return res.status(201).json({ success: true, accessToken, expiresAt });
    } catch (error) {
      console.error("Phone link redemption failed:", error);
      return res.status(503).json({ success: false, error: "Unable to link this phone." });
    }
  });

  async function requirePhoneReadToken(req, res, next) {
    if (req.method !== "GET") {
      return res.status(405).json({ success: false, error: "This phone credential is read-only." });
    }
    const header = String(req.get("authorization") || "");
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!/^[A-Za-z0-9_-]{40,100}$/.test(token)) {
      return res.status(401).json({ success: false, error: "Phone authorization required." });
    }
    try {
      const snapshot = await db.ref("phoneLinkedDevices/" + sha256(token)).once("value");
      const device = snapshot.val();
      if (!device || device.revoked === true || device.scope !== "player:read" ||
          Number(device.expiresAt) <= Date.now()) {
        return res.status(401).json({ success: false, error: "Phone link expired or revoked." });
      }
      req.phonePlayerId = String(device.playerId);
      res.set("Cache-Control", "no-store");
      return next();
    } catch (error) {
      console.error("Phone read authorization failed:", error);
      return res.status(503).json({ success: false, error: "Unable to verify phone access." });
    }
  }

  router.get("/api/phone/v1/snapshot", requirePhoneReadToken, async (req, res) => {
    try {
      const playerId = req.phonePlayerId;
      const [playerSnap, assignmentSnap] = await Promise.all([
        db.ref("players/" + playerId).once("value"),
        db.ref("tournaments/" + new Intl.DateTimeFormat("en-CA", {
          timeZone: "Africa/Addis_Ababa", year: "numeric", month: "2-digit", day: "2-digit"
        }).format(new Date()) + "/playerAssignments/" + playerId).once("value")
      ]);
      const player = playerSnap.val();
      if (!player) return res.status(404).json({ success: false, error: "Player account not found." });
      const assignment = assignmentSnap.val() || null;
      let match = null;
      if (assignment && assignment.matchId) {
        const matchSnap = await db.ref("tournaments/" + new Intl.DateTimeFormat("en-CA", {
          timeZone: "Africa/Addis_Ababa", year: "numeric", month: "2-digit", day: "2-digit"
        }).format(new Date()) + "/matches/" + assignment.matchId).once("value");
        const state = matchSnap.val();
        if (state && Array.isArray(state.players) &&
            state.players.some(item => String(item.telegramId) === playerId)) {
          match = {
            matchId: state.matchId || assignment.matchId,
            status: state.status || "scheduled",
            roundKey: state.roundKey || null,
            roundLabel: state.roundLabel || null,
            scheduledAt: state.scheduledAt || null,
            drawnNumbers: Array.isArray(state.drawnNumbers) ? state.drawnNumbers : [],
            lastCalledNumber: state.lastCalledNumber || null,
            playerCount: state.players.length
          };
        }
      }
      return res.json({
        success: true,
        fetchedAt: Date.now(),
        profile: {
          telegramId: playerId,
          displayName: String(player.displayName || "Player"),
          phoneVerified: player.phoneVerified === true,
          gamesPlayed: Number(player.gamesPlayed || 0),
          gamesWon: Number(player.gamesWon || 0)
        },
        assignment: assignment ? {
          matchId: assignment.matchId || null,
          tournamentDate: assignment.tournamentDate || null,
          roundKey: assignment.roundKey || null,
          groupNumber: assignment.groupNumber || null
        } : null,
        match
      });
    } catch (error) {
      console.error("Phone player snapshot failed:", error);
      return res.status(503).json({ success: false, error: "Unable to load player data." });
    }
  });

  return router;
}

module.exports = { createPhoneReadOnlyRoutes };
