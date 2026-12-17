const test = require("node:test");
const assert = require("node:assert/strict");
const { createAndProcessTransfer, processPendingTransfer } = require("../src/services/walletTransfer");

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function makeDb(seed = {}) {
  let data = clone(seed);
  function get(path) {
    return path.split("/").filter(Boolean).reduce((value, key) => value == null ? undefined : value[key], data);
  }
  function set(path, value) {
    const parts = path.split("/").filter(Boolean);
    if (!parts.length) { data = clone(value) || {}; return; }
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
        for (const [key, value] of Object.entries(values)) set([path, key].filter(Boolean).join("/"), value);
      },
      async transaction(updater) {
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

function playersSeed(balance = 100) {
  return { players: {
    sender: { balance, bonusBalance: 0, transactions: {} },
    recipient: { balance: 0, bonusBalance: 5, transactions: {} }
  } };
}

test("successful transfer atomically debits Main and credits Bonus once", async () => {
  const db = makeDb(playersSeed());
  const result = await createAndProcessTransfer(db, {
    senderId: "sender", recipientId: "recipient", amount: 25, requestId: "telegram:1:10"
  });
  const state = db.dump();
  assert.equal(result.status, "completed");
  assert.equal(state.players.sender.balance, 75);
  assert.equal(state.players.recipient.bonusBalance, 30);
  assert.equal(state.players.sender.transactions[result.transferId].status, "completed");
  assert.equal(state.players.recipient.transactions[result.transferId].status, "completed");
  assert.equal(state.transferReferences[result.transferId].status, "completed");
  assert.deepEqual(state.pendingWalletTransfers, {});
});

test("repeating the same request ID returns one transfer and never moves funds twice", async () => {
  const db = makeDb(playersSeed());
  const input = { senderId: "sender", recipientId: "recipient", amount: 25, requestId: "telegram:1:11" };
  const first = await createAndProcessTransfer(db, input);
  const second = await createAndProcessTransfer(db, input);
  const state = db.dump();
  assert.equal(first.transferId, second.transferId);
  assert.equal(second.status, "completed");
  assert.equal(state.players.sender.balance, 75);
  assert.equal(state.players.recipient.bonusBalance, 30);
});

test("same idempotency key cannot be reused for different transfer details", async () => {
  const db = makeDb(playersSeed());
  await createAndProcessTransfer(db, { senderId: "sender", recipientId: "recipient", amount: 25, requestId: "same-key" });
  const second = await createAndProcessTransfer(db, { senderId: "sender", recipientId: "recipient", amount: 35, requestId: "same-key" });
  assert.equal(second.status, "failed");
  assert.equal(second.reason, "idempotency_key_conflict");
  assert.equal(db.dump().players.sender.balance, 75);
});

test("insufficient funds leaves both balances unchanged", async () => {
  const db = makeDb(playersSeed(20));
  const result = await createAndProcessTransfer(db, {
    senderId: "sender", recipientId: "recipient", amount: 25, requestId: "insufficient"
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "insufficient_funds");
  assert.equal(db.dump().players.sender.balance, 20);
  assert.equal(db.dump().players.recipient.bonusBalance, 5);
});

test("missing recipient does not debit sender", async () => {
  const db = makeDb({ players: { sender: { balance: 100, transactions: {} } } });
  const result = await createAndProcessTransfer(db, {
    senderId: "sender", recipientId: "missing", amount: 25, requestId: "missing-recipient"
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "recipient_missing");
  assert.equal(db.dump().players.sender.balance, 100);
});

test("missing sender does not credit recipient", async () => {
  const db = makeDb({ players: { recipient: { bonusBalance: 5, transactions: {} } } });
  const result = await createAndProcessTransfer(db, {
    senderId: "missing", recipientId: "recipient", amount: 25, requestId: "missing-sender"
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "sender_missing");
  assert.equal(db.dump().players.recipient.bonusBalance, 5);
});

test("concurrent transfers cannot spend the same sender balance twice", async () => {
  const db = makeDb({ players: {
    sender: { balance: 100, transactions: {} },
    recipientA: { bonusBalance: 0, transactions: {} },
    recipientB: { bonusBalance: 0, transactions: {} }
  } });
  const results = await Promise.all([
    createAndProcessTransfer(db, { senderId: "sender", recipientId: "recipientA", amount: 60, requestId: "race-a" }),
    createAndProcessTransfer(db, { senderId: "sender", recipientId: "recipientB", amount: 60, requestId: "race-b" })
  ]);
  const state = db.dump();
  assert.equal(results.filter(item => item.status === "completed").length, 1);
  assert.equal(results.filter(item => item.reason === "insufficient_funds").length, 1);
  assert.equal(state.players.sender.balance, 40);
  assert.equal(state.players.recipientA.bonusBalance + state.players.recipientB.bonusBalance, 60);
});

test("recovers an old pending debit and credits recipient once", async () => {
  const transfer = { senderId: "sender", recipientId: "recipient", amount: 25, status: "pending", createdAt: 1000 };
  const db = makeDb({
    pendingWalletTransfers: { legacy1: transfer },
    players: {
      sender: { balance: 75, transactions: { legacy1: { type: "transfer_sent", amount: 25, to: "recipient", status: "pending", createdAt: 1000 } } },
      recipient: { bonusBalance: 5, transactions: {} }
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

test("does not credit recipient twice while recovering a partially completed legacy transfer", async () => {
  const transfer = { senderId: "sender", recipientId: "recipient", amount: 25, status: "pending", createdAt: 1000 };
  const db = makeDb({
    pendingWalletTransfers: { legacy2: transfer },
    players: {
      sender: { balance: 75, transactions: { legacy2: { type: "transfer_sent", amount: 25, to: "recipient", status: "pending", createdAt: 1000 } } },
      recipient: { bonusBalance: 30, transactions: { legacy2: { type: "transfer_received", amount: 25, from: "sender", status: "completed", createdAt: 1000 } } }
    }
  });
  const result = await processPendingTransfer(db, "legacy2");
  assert.equal(result.status, "completed");
  assert.equal(db.dump().players.recipient.bonusBalance, 30);
});

test("refunds a legacy pending debit if its recipient no longer exists", async () => {
  const transfer = { senderId: "sender", recipientId: "deleted", amount: 25, status: "pending", createdAt: 1000 };
  const db = makeDb({
    pendingWalletTransfers: { legacy3: transfer },
    players: {
      sender: { balance: 75, transactions: { legacy3: { type: "transfer_sent", amount: 25, to: "deleted", status: "pending", createdAt: 1000 } } }
    }
  });
  const result = await processPendingTransfer(db, "legacy3");
  const state = db.dump();
  assert.equal(result.status, "refunded");
  assert.equal(state.players.sender.balance, 100);
  assert.equal(state.players.sender.transactions.legacy3.status, "refunded");
});

test("clears only the matching processing session after terminal completion", async () => {
  const db = makeDb({
    ...playersSeed(),
    botSessions: { sender: {
      type: "transfer", step: "transferProcessing", transferRequestId: "telegram:1:20"
    } }
  });
  const result = await createAndProcessTransfer(db, {
    senderId: "sender", recipientId: "recipient", amount: 10, requestId: "telegram:1:20"
  });
  assert.equal(result.status, "completed");
  assert.equal(db.dump().botSessions.sender, undefined);
});
