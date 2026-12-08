const crypto = require("crypto");

const COLLECTIONS = ["players", "simulators"];
const MAX_EVENTS = 5000;

class CentralPhoneChangeFeed {
  constructor({ db, pgPool }) {
    this.db = db;
    this.pg = pgPool;
    this.epoch = null;
    this.sequence = 0;
    this.events = [];
    this.records = { players: new Map(), simulators: new Map() };
    this.initializing = true;
    this.pendingKeys = new Set();
    this.queue = Promise.resolve();
    this.error = null;
    this.ready = (this.pg ? this.initialize() : Promise.resolve()).catch(error => {
      this.error = error;
      console.error("Central phone change feed initialization failed:", error);
      throw error;
    });
  }

  key(collection, id) { return collection + "/" + id; }

  async initialize() {
    await this.pg.query(`
      CREATE TABLE IF NOT EXISTS central_phone_sync_state (
        singleton_id SMALLINT PRIMARY KEY CHECK (singleton_id = 1),
        epoch TEXT NOT NULL,
        sequence BIGINT NOT NULL DEFAULT 0
      )
    `);
    await this.pg.query(`
      CREATE TABLE IF NOT EXISTS central_phone_sync_changes (
        epoch TEXT NOT NULL,
        sequence BIGINT NOT NULL,
        collection TEXT NOT NULL CHECK (collection IN ('players', 'simulators')),
        record_id TEXT NOT NULL,
        deleted BOOLEAN NOT NULL,
        data JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (epoch, sequence)
      )
    `);
    await this.pg.query(`
      CREATE TABLE IF NOT EXISTS central_phone_sync_records (
        collection TEXT NOT NULL CHECK (collection IN ('players', 'simulators')),
        record_id TEXT NOT NULL,
        data JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (collection, record_id)
      )
    `);
    await this.pg.query(`
      INSERT INTO central_phone_sync_state (singleton_id, epoch, sequence)
      VALUES (1, $1, 0) ON CONFLICT (singleton_id) DO NOTHING
    `, [crypto.randomBytes(16).toString("hex")]);
    const state = await this.pg.query(
      "SELECT epoch, sequence FROM central_phone_sync_state WHERE singleton_id = 1"
    );
    this.epoch = state.rows[0].epoch;
    this.sequence = Number(state.rows[0].sequence);

    const mirror = await this.pg.query(
      "SELECT collection, record_id, data FROM central_phone_sync_records"
    );
    for (const row of mirror.rows) this.records[row.collection].set(row.record_id, row.data);

    const refs = {};
    const connectedRef = this.db.ref(".info/connected");
    connectedRef.on("value", snapshot => {
      if (snapshot.val() === true) {
        if (this.initializing) this.reconcileAfterInitialization = true;
        else this.queueReconcile();
      }
    }, error => console.error("Central feed connection listener:", error));
    for (const collection of COLLECTIONS) {
      const ref = this.db.ref(collection);
      refs[collection] = ref;
      const capture = snapshot => {
        if (this.initializing) this.pendingKeys.add(this.key(collection, snapshot.key));
        else this.queueRefresh(collection, snapshot.key);
      };
      const captureAdded = snapshot => {
        if (this.initializing) this.pendingKeys.add(this.key(collection, snapshot.key));
        else if (!this.records[collection].has(snapshot.key)) this.queueRefresh(collection, snapshot.key);
      };
      ref.on("child_added", captureAdded, error => console.error("Central feed child_added listener:", error));
      ref.on("child_changed", capture, error => console.error("Central feed child_changed listener:", error));
      ref.on("child_removed", capture, error => console.error("Central feed child_removed listener:", error));
    }

    const snapshots = await Promise.all(COLLECTIONS.map(collection => refs[collection].once("value")));
    for (let i = 0; i < COLLECTIONS.length; i++) {
      const collection = COLLECTIONS[i];
      const currentRecords = new Map();
      snapshots[i].forEach(child => currentRecords.set(child.key, child.val()));
      const ids = new Set([...this.records[collection].keys(), ...currentRecords.keys()]);
      for (const id of ids) {
        await this.applyCurrent(collection, id, currentRecords.has(id) ? currentRecords.get(id) : null);
      }
    }
    while (this.pendingKeys.size) {
      const keys = Array.from(this.pendingKeys);
      this.pendingKeys.clear();
      for (const compound of keys) {
        const split = compound.indexOf("/");
        const collection = compound.slice(0, split);
        const id = compound.slice(split + 1);
        const current = await refs[collection].child(id).once("value");
        await this.applyCurrent(collection, id, current.exists() ? current.val() : null);
      }
    }
    this.initializing = false;
    // Firebase does not replay child_changed events missed during disconnection.
    // Reconcile all records against the durable mirror after each reconnect.
    if (this.reconcileAfterInitialization) {
      this.reconcileAfterInitialization = false;
      await this.reconcileFromFirebase();
    }
    // Recover the in-memory cache from the durable journal. A restarted process
    // keeps the same epoch and sequence, so phones can continue incrementally.
    const recent = await this.pg.query(
      "SELECT sequence, collection, record_id, deleted, data FROM central_phone_sync_changes WHERE epoch = $1 ORDER BY sequence DESC LIMIT $2",
      [this.epoch, MAX_EVENTS]
    );
    this.events = recent.rows.reverse().map(row => ({
      sequence: Number(row.sequence), collection: row.collection, id: row.record_id,
      deleted: row.deleted, ...(row.deleted ? {} : { data: row.data })
    }));
  }

  queueReconcile() {
    this.queue = this.queue.then(() => this.reconcileFromFirebase()).catch(error => {
      console.error("Central phone reconnect reconciliation failed:", error);
      this.error = error;
    });
  }

  async reconcileFromFirebase() {
    for (const collection of COLLECTIONS) {
      const snapshot = await this.db.ref(collection).once("value");
      const currentRecords = new Map();
      snapshot.forEach(child => currentRecords.set(child.key, child.val()));
      const ids = new Set([...this.records[collection].keys(), ...currentRecords.keys()]);
      for (const id of ids) {
        await this.applyCurrent(collection, id, currentRecords.has(id) ? currentRecords.get(id) : null);
      }
    }
    this.error = null;
  }

  queueRefresh(collection, id) {
    this.queue = this.queue.then(async () => {
      const snapshot = await this.db.ref(collection + "/" + id).once("value");
      await this.applyCurrent(collection, id, snapshot.exists() ? snapshot.val() : null);
    }).catch(error => {
      console.error("Central phone change feed refresh failed:", collection, id, error);
      this.error = error;
    });
  }

  async applyCurrent(collection, id, value) {
    const map = this.records[collection];
    const existed = map.has(id);
    const previous = existed ? JSON.stringify(map.get(id)) : null;
    if (value === null) {
      if (!existed) return;
      await this.appendEvent({ collection, id, deleted: true });
      map.delete(id);
      return;
    }
    const next = JSON.stringify(value);
    if (existed && previous === next) return;
    await this.appendEvent({ collection, id, deleted: false, data: value });
    map.set(id, value);
  }

  async appendEvent(event) {
    const client = await this.pg.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query(
        "UPDATE central_phone_sync_state SET sequence = sequence + 1 WHERE singleton_id = 1 AND epoch = $1 RETURNING sequence",
        [this.epoch]
      );
      if (!updated.rowCount) throw new Error("Central phone sync epoch changed unexpectedly.");
      const sequence = Number(updated.rows[0].sequence);
      await client.query(
        "INSERT INTO central_phone_sync_changes (epoch, sequence, collection, record_id, deleted, data) VALUES ($1, $2, $3, $4, $5, $6)",
        [this.epoch, sequence, event.collection, event.id, event.deleted, event.deleted ? null : JSON.stringify(event.data)]
      );
      if (event.deleted) {
        await client.query(
          "DELETE FROM central_phone_sync_records WHERE collection = $1 AND record_id = $2",
          [event.collection, event.id]
        );
      } else {
        await client.query(
          "INSERT INTO central_phone_sync_records (collection, record_id, data) VALUES ($1, $2, $3) ON CONFLICT (collection, record_id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()",
          [event.collection, event.id, JSON.stringify(event.data)]
        );
      }
      await client.query("COMMIT");
      this.sequence = sequence;
      this.events.push({
        sequence, collection: event.collection, id: event.id, deleted: event.deleted,
        ...(event.deleted ? {} : { data: JSON.parse(JSON.stringify(event.data)) })
      });
      if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async ensureReady() {
    if (!this.pg) throw new Error("DATABASE_URL is required for central phone synchronization.");
    await this.ready;
    await this.queue;
    if (this.error) throw new Error("Central phone data feed is not ready.");
  }

  async state() {
    await this.ensureReady();
    const result = await this.pg.query(
      "SELECT epoch, sequence FROM central_phone_sync_state WHERE singleton_id = 1"
    );
    this.epoch = result.rows[0].epoch;
    this.sequence = Number(result.rows[0].sequence);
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
      id, data: JSON.parse(JSON.stringify(this.records[collection].get(id)))
    }));
    const state = await this.state();
    const hasMore = offset + selected.length < ids.length;
    return {
      records, nextCursor: hasMore && selected.length ? selected[selected.length - 1] : null,
      hasMore, epoch: state.epoch, sequence: state.sequence
    };
  }

  async changes(epoch, since, limit) {
    await this.ensureReady();
    const state = await this.state();
    if (epoch !== state.epoch) {
      return { resetRequired: true, epoch: state.epoch, sequence: state.sequence, changes: [] };
    }
    const oldestResult = await this.pg.query(
      "SELECT MIN(sequence) AS oldest FROM central_phone_sync_changes WHERE epoch = $1",
      [epoch]
    );
    const oldest = oldestResult.rows[0].oldest == null ? state.sequence + 1 : Number(oldestResult.rows[0].oldest);
    if (since < oldest - 1 || since > state.sequence) {
      return { resetRequired: true, epoch: state.epoch, sequence: state.sequence, changes: [] };
    }
    const result = await this.pg.query(
      "SELECT sequence, collection, record_id, deleted, data FROM central_phone_sync_changes WHERE epoch = $1 AND sequence > $2 ORDER BY sequence ASC LIMIT $3",
      [epoch, since, limit]
    );
    const changes = result.rows.map(row => ({
      sequence: Number(row.sequence), collection: row.collection, id: row.record_id,
      deleted: row.deleted, ...(row.deleted ? {} : { data: row.data })
    }));
    return {
      resetRequired: false, epoch: state.epoch,
      sequence: changes.length ? changes[changes.length - 1].sequence : since,
      hasMore: changes.length === limit && (changes[changes.length - 1].sequence < state.sequence),
      changes
    };
  }
}

function createCentralPhoneChangeFeed({ db, pgPool }) {
  return new CentralPhoneChangeFeed({ db, pgPool });
}

module.exports = { createCentralPhoneChangeFeed };
