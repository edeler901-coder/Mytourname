const test = require("node:test");
const assert = require("node:assert/strict");
const { processPendingTransfer } = require("../src/services/walletTransfer");

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function makeDb(seed = {}, hooks = {}) {
  let data = clone(seed);
  const counts = new Map();

  function get(path) {
    return path.split("/").filter(Boolean).reduce((value, key) => value == null ? undefined : value[key], data);
  }

  function set(path, value) {
    const parts = path.split("/").filter(Boolean);
    if (!parts.length) {
      data = clone(value) || {};
      return;
    }
    let parent = data;
    for (const part of parts.slice(0, -1)) {
      if (!parent[part] || typeof parent[part] !== "object") parent[part] = {};
      parent = parent[part];
    }
    if (value === null || value === undefined) delete parent[parts[parts.length - 1]];
    else parent[parts[parts.length - 1]] = clone(value);
  }

  function ref(path = "") {
    return {
      child(childPath) { return ref([path, childPath].filter(Boolean).join("/")); },
      async once() { return { val: () => clone(get(path)) }; },
      async set(value) { set(path, value); },
      async update(values) {
        for (const [key, value] of Object.entries(values)) set(key, value);
      },
      async transaction(updater) {
        const count = (counts.get(path) || 0) + 1;
        counts.set(path, count);
        if (hooks.beforeTransaction) hooks.beforeTransaction(path, count, data);
        const current = clone(get(path));
        const next = updater(current);
        if (next === undefined) return { committed: false, snapshot: { val: () => clone(get(path)) } };
        set(path, next);
        return { committed: true, snapshot: { val: () => clone(get(path)) } };
      }
    };
  }

  return { ref, dump: () => clone(data) };
}

test("successful transfer debits sender and credits recipient exactly once", async () => {
  const transfer = {
    senderId: "sender", recipientId: "recipient", amount: 25,
    status: "pending", createdAt: 1000
  };
  const db = makeDb({
    pendingWalletTransfers: { tx1: transfer },
    players: {
      sender: { balance: 100, bonusBalance: 0, transactions: {} },
      recipient: { balance: 0, bonusBalance: 5, transactions: {} }
    }
  });

  const result = await processPendingTransfer(db, "tx1");
  const first = db.dump();
  assert.equal(result.status, "completed");
  assert.equal(first.players.sender.balance, 75);
  assert.equal(first.players.recipient.bonusBalance, 30);
  assert.equal(first.players.sender.transactions.tx1.status, "completed");
  assert.equal(first.players.recipient.transactions.tx1.status, "completed");
  assert.equal(first.transferReferences.tx1.status, "completed");
  assert.equal(first.pendingWalletTransfers, undefined);

  const repeated = await processPendingTransfer(db, "tx1");
  const second = db.dump();
  assert.equal(repeated.status, "completed");
  assert.equal(second.players.sender.balance, 75);
  assert.equal(second.players.recipient.bonusBalance, 30);
});

test("missing recipient aborts credit and refunds sender without deleting either account", async () => {
  const transfer = {
    senderId: "sender", recipientId: "missing", amount: 25,
    status: "pending", createdAt: 1000
  };
  const db = makeDb({
    pendingWalletTransfers: { tx2: transfer },
    players: { sender: { balance: 100, bonusBalance: 0, transactions: {} } }
  });

  const result = await processPendingTransfer(db, "tx2");
  const state = db.dump();
  assert.equal(result.status, "refunded");
  assert.equal(state.players.sender.balance, 100);
  assert.equal(state.players.sender.transactions.tx2.status, "refunded");
  assert.equal(state.players.missing, undefined);
});

test("missing sender record aborts debit without creating a player record", async () => {
  const transfer = {
    senderId: "missing", recipientId: "recipient", amount: 25,
    status: "pending", createdAt: 1000
  };
  const db = makeDb({
    pendingWalletTransfers: { tx3: transfer },
    players: { recipient: { balance: 0, bonusBalance: 5, transactions: {} } }
  });

  const result = await processPendingTransfer(db, "tx3");
  const state = db.dump();
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "sender_missing");
  assert.equal(state.players.recipient.bonusBalance, 5);
  assert.equal(state.players.missing, undefined);
});
