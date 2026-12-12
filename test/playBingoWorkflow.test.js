const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const {
  createRoutes
} = require("../src/routes/playBingoRoutes");
const {
  processCurrentMatch
} = require("../src/services/playBingoService");

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createFakeDatabase(seed = {}) {
  const data = clone(seed);

  function get(path) {
    return path.split("/").filter(Boolean).reduce(
      (value, key) => value == null ? undefined : value[key],
      data
    );
  }

  function put(path, value) {
    const keys = path.split("/").filter(Boolean);
    const last = keys.pop();
    let parent = data;
    for (const key of keys) {
      if (!parent[key] || typeof parent[key] !== "object") parent[key] = {};
      parent = parent[key];
    }
    if (value === null) delete parent[last];
    else parent[last] = clone(value);
  }

  return {
    data,
    ref(path) {
      return {
        async once() {
          const value = clone(get(path));
          return { val: () => clone(value) };
        },
        async set(value) {
          put(path, value);
        },
        async transaction(update) {
          const current = clone(get(path));
          const next = update(current);
          if (next === undefined) {
            return {
              committed: false,
              snapshot: { val: () => clone(current) }
            };
          }
          put(path, next);
          return {
            committed: true,
            snapshot: { val: () => clone(next) }
          };
        }
      };
    }
  };
}

function makeCard(start) {
  return {
    B: [start, start + 1, start + 2, start + 3, start + 4],
    I: [start + 5, start + 6, start + 7, start + 8, start + 9],
    N: [start + 10, start + 11, start + 12, start + 13, start + 14],
    G: [start + 15, start + 16, start + 17, start + 18, start + 19],
    O: [start + 20, start + 21, start + 22, start + 23, start + 24]
  };
}

test("Play Bingo workflow: join, countdown, draw numbers, validate BINGO", async t => {
  const originalNow = Date.now;
  let fakeNow = 1_800_000_000_000;
  Date.now = () => fakeNow;

  const db = createFakeDatabase({
    gameConfig: {
      boardCatalog: {
        "1": { card: makeCard(1) },
        "2": { card: makeCard(26) }
      }
    },
    players: {
      "player-1": { displayName: "Test Player 1" },
      "player-2": { displayName: "Test Player 2" }
    }
  });

  const app = express();
  app.use(express.json());
  app.use(createRoutes({
    db,
    requireTelegramAuth(req, res, next) {
      req.telegramUser = { id: req.header("x-player-id") };
      next();
    },
    async getPlayerDisplayName({ telegramId }) {
      return telegramId;
    }
  }));

  const server = app.listen(0);
  await new Promise(resolve => server.once("listening", resolve));
  t.after(async () => {
    Date.now = originalNow;
    await new Promise(resolve => server.close(resolve));
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  async function post(path, playerId, body) {
    const response = await fetch(baseUrl + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-player-id": playerId
      },
      body: JSON.stringify(body || {})
    });
    return { status: response.status, body: await response.json() };
  }

  const firstJoin = await post("/api/play-bingo/join", "player-1", {
    boardNumbers: [1]
  });
  assert.equal(firstJoin.status, 200, "player 1 should join successfully");
  assert.equal(firstJoin.body.match.status, "waiting");

  const secondJoin = await post("/api/play-bingo/join", "player-2", {
    boardNumbers: [2]
  });
  assert.equal(secondJoin.status, 200, "player 2 should join successfully");
  assert.equal(secondJoin.body.match.status, "countdown");
  assert.equal(Object.keys(secondJoin.body.match.players).length, 2);

  await processCurrentMatch(db);
  let liveMatch = db.ref("playBingo/currentMatch");
  let snapshot = await liveMatch.once("value");
  assert.equal(snapshot.val().state.status, "countdown",
    "worker must not start before countdown expiry");

  const seeded = snapshot.val();
  seeded.state.countdownEndsAt = fakeNow - 1;
  await liveMatch.set(seeded);
  await processCurrentMatch(db);

  snapshot = await liveMatch.once("value");
  assert.equal(snapshot.val().state.status, "inprogress",
    "worker should start the match after countdown expiry");
  assert.equal(snapshot.val().calledNumbers.length, 0,
    "no number should be called at the instant the match starts");

  const winningCorners = [1, 5, 21, 25];
  let attempts = 0;
  while (!winningCorners.every(number =>
    (snapshot.val().calledNumbers || []).includes(number)
  ) && attempts < 75) {
    fakeNow += 4001;
    await processCurrentMatch(db);
    snapshot = await liveMatch.once("value");
    attempts += 1;
  }

  assert.ok(winningCorners.every(number =>
    snapshot.val().calledNumbers.includes(number)
  ), "the draw worker should eventually call all four corner numbers");

  const markedNumbers = {
    "1:0:0": true,
    "1:0:4": true,
    "1:4:0": true,
    "1:4:4": true
  };
  const claim = await post("/api/play-bingo/claim", "player-1", {
    markedNumbers
  });

  assert.equal(claim.status, 200, "valid four-corner claim should be accepted");
  assert.equal(claim.body.success, true);
  assert.equal(claim.body.winner, true);

  snapshot = await liveMatch.once("value");
  assert.equal(snapshot.val().state.status, "completed");
  assert.equal(snapshot.val().state.winner.telegramId, "player-1");
});
