const test = require("node:test");
const assert = require("node:assert/strict");
const { createCentralPhoneChangeFeed } = require("../src/services/centralPhoneChangeFeed");

class Snapshot {
  constructor(key, value) {
    this.key = key;
    this.value = value;
  }
  exists() { return this.value !== null && this.value !== undefined; }
  val() { return this.value; }
  forEach(callback) {
    Object.keys(this.value || {}).sort().forEach(key => callback(new Snapshot(key, this.value[key])));
  }
}

function createFakeDatabase(initial) {
  const data = JSON.parse(JSON.stringify(initial));
  const listeners = new Map();
  function ref(path) {
    const parts = path.split("/");
    const collection = parts[0];
    const id = parts[1];
    return {
      child(childId) { return ref(collection + "/" + childId); },
      on(event, callback) {
        const key = collection + ":" + event;
        if (!listeners.has(key)) listeners.set(key, []);
        listeners.get(key).push(callback);
      },
      once() {
        return Promise.resolve(new Snapshot(id || collection, id ? (data[collection][id] ?? null) :
          Object.keys(data[collection]).length ? data[collection] : null));
      }
    };
  }
  function emit(collection, event, id) {
    for (const callback of listeners.get(collection + ":" + event) || []) {
      callback(new Snapshot(id, data[collection][id] ?? null));
    }
  }
  return {
    ref,
    add(collection, id, value) {
      data[collection][id] = value;
      emit(collection, "child_added", id);
    },
    update(collection, id, value) {
      data[collection][id] = value;
      emit(collection, "child_changed", id);
    },
    remove(collection, id) {
      delete data[collection][id];
      emit(collection, "child_removed", id);
    }
  };
}

test("central phone feed pages baseline and emits account changes and deletions", async () => {
  const db = createFakeDatabase({
    players: { p1: { displayName: "ONE", balance: 200 } },
    simulators: { SIM001: { displayName: "Abel 4318", balance: 200 } }
  });
  const feed = createCentralPhoneChangeFeed({ db });
  await feed.ready;

  const baseline = await feed.page("players", null, 1);
  assert.equal(baseline.records.length, 1);
  assert.equal(baseline.records[0].id, "p1");
  assert.equal(baseline.hasMore, false);
  assert.equal(baseline.sequence, 0);

  db.add("players", "p2", { displayName: "TWO", balance: 200 });
  await feed.queue;
  let delta = await feed.changes(feed.epoch, 0, 10);
  assert.equal(delta.changes.length, 1);
  assert.equal(delta.changes[0].id, "p2");
  assert.equal(delta.changes[0].deleted, false);

  db.update("players", "p2", { displayName: "TWO", balance: 250 });
  await feed.queue;
  delta = await feed.changes(feed.epoch, delta.sequence, 10);
  assert.equal(delta.changes.length, 1);
  assert.equal(delta.changes[0].data.balance, 250);

  db.remove("players", "p2");
  await feed.queue;
  delta = await feed.changes(feed.epoch, delta.sequence, 10);
  assert.equal(delta.changes.length, 1);
  assert.equal(delta.changes[0].deleted, true);
  assert.equal((await feed.page("players", null, 10)).records.length, 1);
});

test("central phone feed requires a fresh snapshot after server epoch changes", async () => {
  const db = createFakeDatabase({ players: {}, simulators: {} });
  const feed = createCentralPhoneChangeFeed({ db });
  await feed.ready;
  const result = await feed.changes("00000000000000000000000000000000", 0, 10);
  assert.equal(result.resetRequired, true);
  assert.equal(result.epoch, feed.epoch);
});
