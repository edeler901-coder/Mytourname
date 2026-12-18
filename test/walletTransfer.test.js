const test = require("node:test");
const assert = require("node:assert/strict");
const { processPlayerTransfer, cancelPlayerTransfer } = require("../src/services/walletTransfer");

function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function makeDb(seed) {
  let data = clone(seed || {});
  function get(path) { return path.split("/").filter(Boolean).reduce((v, k) => v == null ? undefined : v[k], data); }
  function set(path, value) {
    const parts = path.split("/").filter(Boolean); let node = data;
    for (const key of parts.slice(0, -1)) { if (!node[key] || typeof node[key] !== "object") node[key] = {}; node = node[key]; }
    if (!parts.length) data = clone(value) || {};
    else if (value === null || value === undefined) delete node[parts[parts.length - 1]];
    else node[parts[parts.length - 1]] = clone(value);
  }
  function ref(path) {
    return {
      child(p) { return ref([path, p].filter(Boolean).join("/")); },
      async once() { return { val: () => clone(get(path)), exists: () => get(path) !== undefined, child(p) { const value = get([path, p].filter(Boolean).join("/")); return { exists: () => value !== undefined }; } }; },
      async update(values) { for (const [k, v] of Object.entries(values)) set([path, k].filter(Boolean).join("/"), v); },
      async transaction(fn) { const next = fn(clone(get(path))); if (next === undefined) return { committed: false, snapshot: snap(get(path), path) }; set(path, next); return { committed: true, snapshot: snap(get(path), path) }; }
    };
  }
  function snap(value, path) { return { val: () => clone(value), child(p) { const v = get([path, p].filter(Boolean).join("/")); return { exists: () => v !== undefined }; } }; }
  return { ref, dump: () => clone(data) };
}
function seed(balance = 100) { return { players: {
  sender: { phoneVerified: true, balance, bonusBalance: 0, transactions: {} },
  recipient: { phoneVerified: true, balance: 0, bonusBalance: 5, transactions: {} }
}, walletTransfers: { t1: { transferId: "t1", senderId: "sender", recipientId: "recipient", amount: 25, fee: 0, status: "processing", createdAt: 1000 } } }; }

test("debits Main and credits recipient Bonus exactly once", async () => {
  const db = makeDb(seed());
  const first = await processPlayerTransfer(db, "t1", "sender");
  const second = await processPlayerTransfer(db, "t1", "sender");
  const state = db.dump();
  assert.equal(first.status, "completed"); assert.equal(second.status, "completed");
  assert.equal(state.players.sender.balance, 75); assert.equal(state.players.recipient.bonusBalance, 30);
  assert.equal(state.players.sender.transactions.t1.status, "completed");
  assert.equal(state.walletTransfers.t1.status, "completed");
});

test("keeps sender history pending and safely retries when recipient is unavailable", async () => {
  const data = seed(); data.players.recipient.phoneVerified = false;
  const db = makeDb(data);
  const first = await processPlayerTransfer(db, "t1", "sender");
  assert.equal(first.status, "credit_pending");
  assert.equal(db.dump().players.sender.balance, 75);
  assert.equal(db.dump().players.sender.transactions.t1.status, "pending");
  db.dump().players.recipient.phoneVerified = true;
  const state = db.dump(); state.players.recipient.phoneVerified = true;
  const retryDb = makeDb(state);
  const second = await processPlayerTransfer(retryDb, "t1", "sender");
  assert.equal(second.status, "completed");
  assert.equal(retryDb.dump().players.sender.balance, 75);
  assert.equal(retryDb.dump().players.recipient.bonusBalance, 30);
});

test("does not debit when Main balance is insufficient", async () => {
  const db = makeDb(seed(20));
  await assert.rejects(() => processPlayerTransfer(db, "t1", "sender"), /insufficient/i);
  assert.equal(db.dump().players.sender.balance, 20);
  assert.equal(db.dump().players.recipient.bonusBalance, 5);
});

test("cancellation and confirmation cannot both win the transfer status", async () => {
  const data = seed(); data.walletTransfers.t1.status = "awaiting_confirmation";
  const db = makeDb(data);
  const cancelled = await cancelPlayerTransfer(db, "t1", "sender");
  assert.equal(cancelled, true);
  const state = await processPlayerTransfer(db, "t1", "sender").catch(() => null);
  assert.equal(state, null);
  assert.equal(db.dump().players.sender.balance, 100);
  assert.equal(db.dump().players.recipient.bonusBalance, 5);
});

test("rejects a transfer reference owned by another sender", async () => {
  const db = makeDb(seed());
  await assert.rejects(() => processPlayerTransfer(db, "t1", "intruder"), /not found/i);
});
