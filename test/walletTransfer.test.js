const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createAndProcessTransfer,
  processPendingTransfer
} = require("../src/services/walletTransfer");

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function makeDb(seed = {}, hooks = {}) {
  let data = clone(seed);
  const counts = new Map();
  const readPaths = new Set();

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
      async once() {
        readPaths.add(path);
        return { val: () => clone(get(path)) };
      },
      async set(value) { set(path, value); },
      async update(values) {
        for (const [key, value] of Object.entries(values)) set(key, value);
      },
      async transaction(updater) {
        const count = (counts.get(path) || 0) + 1;
        counts.set(path, count);
        if (hooks.beforeTransaction) hooks.beforeTransaction(path, count, data);
        const needsInitialRead = (hooks.initialNullTransactionPaths || []).includes(path) && !readPaths.has(path);
        const current = needsInitialRead ? null : clone(get(path));
        const next = updater(current);
        if (next === undefined) return { committed: false, snapshot: { val: () => clone(get(path)) } };
        set(path, next);
        return { committed: true, snapshot: { val: () => clone(get(path)) } };
      }
    };
  }

  return { ref, dump: () => clone(data) };
}

test("preloads players before transaction when RTDB cache is initially empty", async () => {
  const db = makeDb({
    players: {
      sender: { balance: 100, bonusBalance: 0, transactions: {} },
      recipient: { balance: 0, bonusBalance: 0, transactions: {} }
    }
  }, { initialNullTransactionPaths: ["players"] });

  const result = await createAndProcessTransfer(db, {
    senderId: "sender", recipientId: "recipient", amount: 10, requestId: "telegram:cache-prime"
  });

  const state = db.dump();
  assert.equal(result.status, "completed");
  assert.equal(state.players.sender.balance, 90);
  assert.equal(state.players.recipient.bonusBalance, 10);
});

test("successful transfer atomically debits main and credits bonus exactly once", async () => {
  const db = makeDb({
    players: {
      sender: { balance: 100, bonusBalance: 0, transactions: {} },
      recipient: { balance: 0, bonusBalance: 5, transactions: {} }
    }
  });

  const result = await createAndProcessTransfer(db, {
    senderId: "sender", recipientId: "recipient", amount: 25, requestId: "telegram:1:10"
  });
  const first = db.dump();
  assert.equal(result.status, "completed");
  assert.equal(first.players.sender.balance, 75);
  assert.equal(first.players.recipient.bonusBalance, 30);
  assert.equal(first.players.sender.transactions[result.transferId].status, "completed");
  assert.equal(first.players.recipient.transactions[result.transferId].status, "completed");
  assert.equal(first.transferReferences[result.transferId].status, "completed");
  assert.deepEqual(first.pendingWalletTransfers, {});

  const repeated = await createAndProcessTransfer(db, {
    senderId: "sender", recipientId: "recipient", amount: 25, requestId: "telegram:1:10"
  });
  const second = db.dump();
  assert.equal(repeated.status, "completed");
  assert.equal(repeated.transferId, result.transferId);
  assert.equal(second.players.sender.balance, 75);
  assert.equal(second.players.recipient.bonusBalance, 30);
});

test("missing recipient fails without debiting sender", async () => {
  const db = makeDb({
    players: { sender: { balance: 100, bonusBalance: 0, transactions: {} } }
  });

  const result = await createAndProcessTransfer(db, {
    senderId: "sender", recipientId: "missing", amount: 25, requestId: "telegram:1:11"
  });
  const state = db.dump();
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "recipient_missing");
  assert.equal(state.players.sender.balance, 100);
  assert.deepEqual(state.players.sender.transactions, {});
  assert.equal(state.players.missing, undefined);
});

test("missing sender fails without creating either player", async () => {
  const db = makeDb({
    players: { recipient: { balance: 0, bonusBalance: 5, transactions: {} } }
  });

  const result = await createAndProcessTransfer(db, {
    senderId: "missing", recipientId: "recipient", amount: 25, requestId: "telegram:1:12"
  });
  const state = db.dump();
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "sender_missing");
  assert.equal(state.players.recipient.bonusBalance, 5);
  assert.equal(state.players.missing, undefined);
});

test("two concurrent transfers cannot spend the same sender funds twice", async () => {
  const db = makeDb({
    players: {
      sender: { balance: 100, bonusBalance: 0, transactions: {} },
      recipientA: { balance: 0, bonusBalance: 0, transactions: {} },
      recipientB: { balance: 0, bonusBalance: 0, transactions: {} }
    }
  });

  const results = await Promise.all([
    createAndProcessTransfer(db, {
      senderId: "sender", recipientId: "recipientA", amount: 60, requestId: "telegram:1:13"
    }),
    createAndProcessTransfer(db, {
      senderId: "sender", recipientId: "recipientB", amount: 60, requestId: "telegram:1:14"
    })
  ]);

  const state = db.dump();
  assert.equal(results.filter(result => result.status === "completed").length, 1);
  assert.equal(results.filter(result => result.reason === "insufficient_funds").length, 1);
  assert.equal(state.players.sender.balance, 40);
  assert.equal(state.players.recipientA.bonusBalance + state.players.recipientB.bonusBalance, 60);
});

test("legacy pending sender debit is completed with one atomic recipient credit", async () => {
  const transfer = {
    senderId: "sender", recipientId: "recipient", amount: 25,
    status: "pending", createdAt: 1000
  };
  const db = makeDb({
    pendingWalletTransfers: { legacy1: transfer },
    players: {
      sender: {
        balance: 75,
        transactions: {
          legacy1: { type: "transfer_sent", amount: 25, to: "recipient", status: "pending", createdAt: 1000 }
        }
      },
      recipient: { balance: 0, bonusBalance: 5, transactions: {} }
    }
  });

  const result = await processPendingTransfer(db, "legacy1");
  const state = db.dump();
  assert.equal(result.status, "completed");
  assert.equal(state.players.sender.balance, 75);
  assert.equal(state.players.recipient.bonusBalance, 30);
  assert.equal(state.players.sender.transactions.legacy1.status, "completed");
  assert.equal(state.players.recipient.transactions.legacy1.status, "completed");
});
