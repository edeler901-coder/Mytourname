const crypto = require("crypto");

const COLLECTIONS = ["players", "simulators"];
const MAX_EVENTS = 50000;

class CentralPhoneChangeFeed {
  constructor(db) {
    this.db = db;
    this.epoch = crypto.randomBytes(16).toString("hex");
    this.sequence = 0;
    this.events = [];
    this.records = {
      players: new Map(),
      simulators: new Map()
    };
    this.initializing = true;
    this.pendingKeys = new Set();
    this.queue = Promise.resolve();
    this.error = null;
    this.ready = this.initialize().catch(error => {
      this.error = error;
      console.error("Central phone change feed initialization failed:", error);
    });
  }

  key(collection, id) {
    return collection + "/" + id;
  }

  async initialize() {
    const refs = {};
    for (const collection of COLLECTIONS) {
      const ref = this.db.ref(collection);
      refs[collection] = ref;
      const capture = snapshot => {
        this.pendingKeys.add(this.key(collection, snapshot.key));
      };
      ref.on("child_added", capture, error => console.error("Central feed child_added listener:", error));
      ref.on("child_changed", capture, error => console.error("Central feed child_changed listener:", error));
      ref.on("child_removed", capture, error => console.error("Central feed child_removed listener:", error));
    }

    const snapshots = await Promise.all(COLLECTIONS.map(collection =>
      refs[collection].once("value")
    ));
    for (let i = 0; i < COLLECTIONS.length; i++) {
      const collection = COLLECTIONS[i];
      const snapshot = snapshots[i];
      snapshot.forEach(child => {
        this.records[collection].set(child.key, child.val());
      });
    }

    // Re-read every key observed while the initial snapshot was loading.
    // This closes the snapshot/listener race without treating initial records
    // as new changes; only differences from the baseline become feed events.
    while (this.pendingKeys.size) {
      const keys = Array.from(this.pendingKeys);
      this.pendingKeys.clear();
      for (const compound of keys) {
        const split = compound.indexOf("/");
        const collection = compound.slice(0, split);
        const id = compound.slice(split + 1);
        const current = await refs[collection].child(id).once("value");
        this.applyCurrent(collection, id, current.exists() ? current.val() : null);
      }
    }
    this.initializing = false;
  }

  queueRefresh(collection, id) {
    this.queue = this.queue.then(async () => {
      const snapshot = await this.db.ref(collection + "/" + id).once("value");
      this.applyCurrent(collection, id, snapshot.exists() ? snapshot.val() : null);
    }).catch(error => {
      console.error("Central phone change feed refresh failed:", collection, id, error);
    });
  }

  applyCurrent(collection, id, value) {
    const map = this.records[collection];
    const existed = map.has(id);
    const previous = existed ? JSON.stringify(map.get(id)) : null;
    if (value === null) {
      if (!existed) return;
      map.delete(id);
      this.appendEvent({ collection, id, deleted: true });
      return;
    }
    const next = JSON.stringify(value);
    if (existed && previous === next) return;
    map.set(id, value);
    this.appendEvent({ collection, id, deleted: false, data: value });
  }

  appendEvent(event) {
    this.sequence += 1;
    this.events.push({
      sequence: this.sequence,
      collection: event.collection,
      id: event.id,
      deleted: event.deleted,
      ...(event.deleted ? {} : { data: JSON.parse(JSON.stringify(event.data)) })
    });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
  }

  async ensureReady() {
    await this.ready;
    if (this.error) throw new Error("Central phone data feed is not ready.");
  }

  async state() {
    await this.ensureReady();
    return { epoch: this.epoch, sequence: this.sequence };
  }

  async page(collection, cursor, limit) {
    await this.ensureReady();
    if (!COLLECTIONS.includes(collection)) throw new Error("Unsupported central collection.");
    const ids = Array.from(this.records[collection].keys()).sort();
    const start = cursor ? ids.findIndex(id => id > cursor) : 0;
    const offset = start < 0 ? ids.length : start;
    const selected = ids.slice(offset, offset + limit);
    const records = selected.map(id => ({
      id,
      data: JSON.parse(JSON.stringify(this.records[collection].get(id)))
    }));
    const hasMore = offset + selected.length < ids.length;
    return {
      records,
      nextCursor: hasMore && selected.length ? selected[selected.length - 1] : null,
      hasMore,
      epoch: this.epoch,
      sequence: this.sequence
    };
  }

  async changes(epoch, since, limit) {
    await this.ensureReady();
    if (epoch !== this.epoch) {
      return { resetRequired: true, epoch: this.epoch, sequence: this.sequence, changes: [] };
    }
    const oldest = this.events.length ? this.events[0].sequence : this.sequence + 1;
    if (since < oldest - 1 || since > this.sequence) {
      return { resetRequired: true, epoch: this.epoch, sequence: this.sequence, changes: [] };
    }
    const available = this.events.filter(event => event.sequence > since);
    const changes = available.slice(0, limit);
    const hasMore = available.length > changes.length;
    return {
      resetRequired: false,
      epoch: this.epoch,
      sequence: changes.length ? changes[changes.length - 1].sequence : since,
      hasMore,
      changes
    };
  }

  startListeners() {
    for (const collection of COLLECTIONS) {
      const ref = this.db.ref(collection);
      const onChange = snapshot => {
        if (this.initializing) {
          this.pendingKeys.add(this.key(collection, snapshot.key));
          return;
        }
        this.queueRefresh(collection, snapshot.key);
      };
      ref.on("child_added", onChange, error => console.error("Central feed listener:", error));
      ref.on("child_changed", onChange, error => console.error("Central feed listener:", error));
      ref.on("child_removed", onChange, error => console.error("Central feed listener:", error));
    }
  }
}

function createCentralPhoneChangeFeed({ db }) {
  const feed = new CentralPhoneChangeFeed(db);
  feed.startListeners();
  return feed;
}

module.exports = { createCentralPhoneChangeFeed };
