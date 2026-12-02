const admin = require("firebase-admin");

function getServiceAccount() {
  const raw = String(process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
  if (!raw) {
    throw new Error("Missing FIREBASE_SERVICE_ACCOUNT. Add the Firebase service-account JSON to the Render environment.");
  }
  let account;
  try {
    account = JSON.parse(raw);
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT is not valid JSON.");
  }
  if (!account || !account.project_id || !account.client_email || !account.private_key) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT is missing project_id, client_email, or private_key.");
  }
  return account;
}

function initializeFirebase() {
  if (admin.apps.length) return admin.app();
  const databaseURL = String(process.env.FIREBASE_DATABASE_URL || "").trim();
  if (!databaseURL) throw new Error("Missing FIREBASE_DATABASE_URL.");
  return admin.initializeApp({
    credential: admin.credential.cert(getServiceAccount()),
    databaseURL
  });
}

function getDatabase() {
  initializeFirebase();
  return admin.database();
}

// Preserve the production module's { db } import contract for migrated services.
const db = getDatabase();

module.exports = { admin, db, initializeFirebase, getDatabase };
