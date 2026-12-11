const crypto = require("crypto");

// Tokens stay in process memory, expire quickly, and are consumed once.
// The admin bot is the only caller that can issue them after checking ADMIN_ID.
const previewTokens = new Map();
const TOKEN_TTL_MS = 5 * 60 * 1000;

function issueAdminPreviewToken(adminId) {
  if (!adminId) throw new Error("Admin identity is required to create a preview link.");

  const now = Date.now();
  for (const [token, expiresAt] of previewTokens) {
    if (expiresAt <= now) previewTokens.delete(token);
  }

  const token = crypto.randomBytes(32).toString("hex");
  previewTokens.set(token, now + TOKEN_TTL_MS);
  return token;
}

function consumeAdminPreviewToken(token) {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return false;

  const expiresAt = previewTokens.get(token);
  previewTokens.delete(token);
  return Boolean(expiresAt && expiresAt > Date.now());
}

module.exports = { issueAdminPreviewToken, consumeAdminPreviewToken };
