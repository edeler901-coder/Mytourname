const admin = require("firebase-admin");

if (!admin.apps.length) {
  const rawServiceAccount = String(
    process.env.FIREBASE_SERVICE_ACCOUNT || ""
  ).trim();

  if (!rawServiceAccount) {
    throw new Error(
      "Missing FIREBASE_SERVICE_ACCOUNT. Add the Firebase service-account JSON to this Render service's environment variables."
    );
  }

  let serviceAccount;
  try {
    serviceAccount = JSON.parse(rawServiceAccount);
  } catch {
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT is not valid JSON. Paste the complete service-account JSON, preserving its quotes and braces."
    );
  }

  if (
    !serviceAccount ||
    typeof serviceAccount !== "object" ||
    !serviceAccount.project_id ||
    !serviceAccount.client_email ||
    !serviceAccount.private_key
  ) {
    throw new Error(
      "FIREBASE_SERVICE_ACCOUNT is missing required fields: project_id, client_email, or private_key."
    );
  }

  const databaseURL = String(process.env.FIREBASE_DATABASE_URL || "").trim();
  if (!databaseURL) {
    throw new Error(
      "Missing FIREBASE_DATABASE_URL. Add the Firebase Realtime Database URL to this Render service's environment variables."
    );
  }

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL
  });
}

const db = admin.database();

module.exports = { admin, db };
