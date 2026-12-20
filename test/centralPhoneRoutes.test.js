const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const { createCentralPhoneRoutes } = require("../src/routes/centralPhoneRoutes");

class Snapshot {
  constructor(key, value) { this.key = key; this.value = value; }
  val() { return this.value === undefined ? null : this.value; }
  exists() { return this.value !== undefined && this.value !== null; }
  forEach(callback) {
    Object.keys(this.value || {}).forEach(key => callback(new Snapshot(key, this.value[key])));
  }
}

function fakeDb() {
  const values = new Map();
  const read = path => {
    if (values.has(path)) return values.get(path);
    const prefix = path + "/";
    const children = {};
    for (const [key, value] of values.entries()) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes("/")) {
        children[key.slice(prefix.length)] = value;
      }
    }
    return Object.keys(children).length ? children : null;
  };
  return {
    ref(path) {
      return {
        once: async () => new Snapshot(path.split("/").pop(), read(path)),
        set: async value => { values.set(path, value); },
        remove: async () => { values.delete(path); },
        transaction: async updater => {
          const current = read(path);
          const next = updater(current);
          if (next === undefined || next === null) {
            return { committed: false, snapshot: new Snapshot(path, current) };
          }
          values.set(path, next);
          return { committed: true, snapshot: new Snapshot(path, next) };
        }
      };
    }
  };
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

async function issueCode(db, id, code) {
  await db.ref("centralPhoneChallenges/" + id).set({
    codeHash: sha256(code), createdAt: Date.now(),
    expiresAt: Date.now() + 300000, consumedAt: null
  });
  return id + "." + code;
}

test("central phone pairing is one-device-only and read API requires its bearer token", async t => {
  const db = fakeDb();
  const feed = {
    state: async () => ({ epoch: "a".repeat(32), sequence: 7 }),
    page: async () => ({
      records: [{ id: "player-1", data: { displayName: "ONE", balance: 200 } }],
      nextCursor: null, hasMore: false, epoch: "a".repeat(32), sequence: 7
    }),
    changes: async (epoch, since) => ({
      resetRequired: false, epoch, sequence: since, hasMore: false, changes: []
    })
  };
  const app = express();
  app.use(express.json());
  app.use(createCentralPhoneRoutes({ db, feed }));
  const server = app.listen(0);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;

  const code1 = await issueCode(db, "1".repeat(32), "A1B2C3D4E5");
  const redeem1 = await fetch(base + "/api/central-phone/redeem", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingCode: code1 })
  });
  assert.equal(redeem1.status, 201);
  const first = await redeem1.json();
  assert.ok(first.accessToken);

  const state = await fetch(base + "/api/central-phone/v1/state", {
    headers: { authorization: "Bearer " + first.accessToken }
  });
  assert.equal(state.status, 200);
  assert.equal((await state.json()).sequence, 7);

  const records = await fetch(base + "/api/central-phone/v1/records?collection=players", {
    headers: { authorization: "Bearer " + first.accessToken }
  });
  assert.equal(records.status, 200);
  assert.equal((await records.json()).records[0].id, "player-1");

  const code2 = await issueCode(db, "2".repeat(32), "F1E2D3C4B5");
  const secondAttempt = await fetch(base + "/api/central-phone/redeem", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingCode: code2 })
  });
  assert.equal(secondAttempt.status, 409);

  const unauthorized = await fetch(base + "/api/central-phone/v1/state");
  assert.equal(unauthorized.status, 401);

  const devices = await db.ref("centralPhoneDevices").once("value");
  const revoke = {};
  devices.forEach(child => { revoke[child.key] = child.val(); });
  for (const [hash, device] of Object.entries(revoke)) {
    await db.ref("centralPhoneDevices/" + hash).set({ ...device, revoked: true });
  }
  await db.ref("centralPhoneControl/activeDeviceHash").set(null);
  const replacement = await fetch(base + "/api/central-phone/redeem", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ pairingCode: code2 })
  });
  assert.equal(replacement.status, 201);
});
