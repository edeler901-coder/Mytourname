const crypto = require("crypto");
const express = require("express");

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const PAGE_SIZE_MAX = 250;

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function verifyAdminInitData(initData) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const adminId = String(process.env.ADMIN_ID || "");
  if (!botToken || !adminId || typeof initData !== "string" || !initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const receivedHash = params.get("hash");
    if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return null;
    params.delete("hash");
    const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => key + "=" + value).join("\n");
    const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
    const calculatedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
    const received = Buffer.from(receivedHash, "hex");
    const calculated = Buffer.from(calculatedHash, "hex");
    if (received.length !== calculated.length || !crypto.timingSafeEqual(received, calculated)) return null;
    const authDate = Number(params.get("auth_date"));
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(authDate) || authDate > now + 30 || now - authDate > 86400) return null;
    const user = JSON.parse(params.get("user") || "null");
    return user && String(user.id) === adminId ? user : null;
  } catch (_) {
    return null;
  }
}

function createCentralPhoneRoutes({ db, feed }) {
  const router = express.Router();

  router.post("/api/central-phone/challenge", (req, res) => {
    const admin = verifyAdminInitData(req.get("x-telegram-init-data"));
    if (!admin) return res.status(403).json({ success: false, error: "Admin Telegram authorization required." });
    const id = crypto.randomBytes(16).toString("hex");
    const code = crypto.randomBytes(5).toString("hex").toUpperCase();
    const now = Date.now();
    db.ref("centralPhoneChallenges/" + id).set({
      codeHash: sha256(code), createdAt: now, expiresAt: now + CHALLENGE_TTL_MS, consumedAt: null
    }).then(() => {
      res.set("Cache-Control", "no-store");
      return res.status(201).json({ success: true, pairingCode: id + "." + code, expiresAt: now + CHALLENGE_TTL_MS });
    }).catch(error => {
      console.error("Central phone challenge creation failed:", error);
      return res.status(503).json({ success: false, error: "Unable to create central phone authorization." });
    });
  });

  router.post("/api/central-phone/redeem", async (req, res) => {
    const value = String(req.body && req.body.pairingCode || "").replace(/\s+/g, "").toUpperCase();
    const match = value.match(/^([a-f0-9]{32})\.([a-f0-9]{10})$/i);
    if (!match) return res.status(400).json({ success: false, error: "Invalid or expired admin link." });
    const id = match[1].toLowerCase();
    const codeHash = sha256(match[2]);
    const ref = db.ref("centralPhoneChallenges/" + id);
    const now = Date.now();
    try {
      const token = crypto.randomBytes(32).toString("base64url");
      const tokenHash = sha256(token);

      // Reserve the single phone slot before consuming the challenge. If a phone
      // is already active, the admin's new code remains usable after revocation.
      const lockRef = db.ref("centralPhoneControl/activeDeviceHash");
      const lock = await lockRef.transaction(current => current == null ? tokenHash : undefined);
      if (!lock.committed || lock.snapshot.val() !== tokenHash) {
        return res.status(409).json({
          success: false,
          error: "A central phone is already authorized. Revoke it with the admin bot before pairing a replacement."
        });
      }

      const result = await ref.transaction(current => {
        if (current === null) return null;
        if (current.consumedAt || Number(current.expiresAt) <= now || current.codeHash !== codeHash) return;
        return { ...current, consumedAt: now };
      });
      if (!result.committed || !result.snapshot.val()) {
        await lockRef.transaction(current => current === tokenHash ? null : current);
        return res.status(401).json({ success: false, error: "Invalid, expired, or already used admin link." });
      }

      try {
        await db.ref("centralPhoneDevices/" + tokenHash).set({
          createdAt: Date.now(), revoked: false, scope: "central:read"
        });
      } catch (writeError) {
        await lockRef.transaction(current => current === tokenHash ? null : current);
        throw writeError;
      }
      await ref.remove();
      res.set("Cache-Control", "no-store");
      return res.status(201).json({ success: true, accessToken: token, expiresAt: null });
    } catch (error) {
      console.error("Central phone redemption failed:", error);
      return res.status(503).json({ success: false, error: "Unable to authorize central phone." });
    }
  });

  async function requireCentralPhone(req, res, next) {
    const header = String(req.get("authorization") || "");
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!/^[A-Za-z0-9_-]{40,100}$/.test(token)) {
      return res.status(401).json({ success: false, error: "Central phone authorization required." });
    }
    try {
      const snap = await db.ref("centralPhoneDevices/" + sha256(token)).once("value");
      const device = snap.val();
      if (!device || device.revoked === true || device.scope !== "central:read" ||
          (device.expiresAt && Number(device.expiresAt) <= Date.now())) {
        return res.status(401).json({ success: false, error: "Central phone authorization expired or revoked." });
      }
      res.set("Cache-Control", "no-store");
      req.centralPhoneDevice = device;
      return next();
    } catch (error) {
      console.error("Central phone authorization check failed:", error);
      return res.status(503).json({ success: false, error: "Unable to verify central phone authorization." });
    }
  }

  router.get("/api/central-phone/v1/state", requireCentralPhone, async (req, res) => {
    try {
      const state = await feed.state();
      return res.json({ success: true, ...state });
    } catch (error) {
      console.error("Central phone sync state failed:", error);
      return res.status(503).json({ success: false, error: "Central change feed is not ready." });
    }
  });

  router.get("/api/central-phone/v1/changes", requireCentralPhone, async (req, res) => {
    const epoch = String(req.query.epoch || "");
    const since = Number.parseInt(req.query.since, 10);
    const limit = Math.min(500, Math.max(1, Number.parseInt(req.query.limit, 10) || 250));
    if (!/^[a-f0-9]{32}$/.test(epoch) || !Number.isSafeInteger(since) || since < 0) {
      return res.status(400).json({ success: false, error: "A valid sync epoch and sequence are required." });
    }
    try {
      const result = await feed.changes(epoch, since, limit);
      return res.json({ success: true, ...result });
    } catch (error) {
      console.error("Central phone incremental changes failed:", error);
      return res.status(503).json({ success: false, error: "Central change feed is not ready." });
    }
  });

  router.get("/api/central-phone/v1/records", requireCentralPhone, async (req, res) => {
    const collection = String(req.query.collection || "");
    if (collection !== "players" && collection !== "simulators") {
      return res.status(400).json({ success: false, error: "Collection must be players or simulators." });
    }
    const limit = Math.min(PAGE_SIZE_MAX, Math.max(1, Number.parseInt(req.query.limit, 10) || 100));
    const cursor = String(req.query.cursor || "");
    if (cursor.length > 256 || /[.#$\[\]\/]/.test(cursor)) {
      return res.status(400).json({ success: false, error: "Invalid page cursor." });
    }
    try {
      const result = await feed.page(collection, cursor, limit);
      return res.json({
        success: true, collection, records: result.records, count: result.records.length,
        nextCursor: result.nextCursor, hasMore: result.hasMore,
        epoch: result.epoch, sequence: result.sequence, fetchedAt: Date.now()
      });
    } catch (error) {
      console.error("Central phone record page failed:", { collection, error });
      return res.status(503).json({ success: false, error: "Unable to read central records." });
    }
  });

  return router;
}

module.exports = { createCentralPhoneRoutes };
