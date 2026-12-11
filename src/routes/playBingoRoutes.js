const express = require("express");
const crypto = require("crypto");
const { getBoard } = require("../domain/bingo/boardCatalog");

const LETTERS = ["B", "I", "N", "G", "O"];

function normalizeCode(value) {
  return String(value || "").trim().toUpperCase();
}

function validBoardNumber(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 1 && number <= 100 ? number : null;
}

function hasWinningPattern(rows, drawnNumbers) {
  if (!Array.isArray(rows) || rows.length !== 5) return false;
  const called = new Set((drawnNumbers || []).map(Number));
  const marked = (row, column) => {
    const number = Number(rows[row] && rows[row][column]);
    return number === 0 || called.has(number);
  };

  for (let row = 0; row < 5; row += 1) {
    if ([0, 1, 2, 3, 4].every(column => marked(row, column))) return true;
  }
  for (let column = 0; column < 5; column += 1) {
    if ([0, 1, 2, 3, 4].every(row => marked(row, column))) return true;
  }
  if ([0, 1, 2, 3, 4].every(index => marked(index, index))) return true;
  if ([0, 1, 2, 3, 4].every(index => marked(index, 4 - index))) return true;
  return [[0, 0], [0, 4], [4, 0], [4, 4]].every(([row, column]) => marked(row, column));
}

function makePublicRoom(room, viewerId) {
  const players = Object.values(room.players || {});
  const viewer = (room.players || {})[String(viewerId)];
  return {
    code: room.code,
    status: room.status,
    hostName: room.hostName,
    playerCount: players.length,
    players: players.map(player => ({
      displayName: player.displayName,
      boardNumber: player.boardNumber,
      isHost: String(player.telegramId) === String(room.hostId)
    })),
    drawnNumbers: Array.isArray(room.drawnNumbers) ? room.drawnNumbers : [],
    lastCalledNumber: room.lastCalledNumber || null,
    lastCalledAt: Number(room.lastCalledAt || 0),
    startedAt: Number(room.startedAt || 0),
    winner: room.winner ? {
      displayName: room.winner.displayName,
      boardNumber: room.winner.boardNumber,
      card: room.winner.card,
      claimedAt: room.winner.claimedAt,
      isYou: String(room.winner.telegramId) === String(viewerId)
    } : null,
    isHost: String(room.hostId) === String(viewerId),
    ownBoardNumber: viewer ? viewer.boardNumber : null,
    ownCard: viewer ? viewer.card : null
  };
}

function createRoutes(dependencies) {
  const { db, requireTelegramAuth, getPlayerDisplayName } = dependencies;
  const router = express.Router();

  async function getPlayerName(req) {
    return getPlayerDisplayName({
      telegramId: String(req.telegramUser.id),
      isSimulator: false,
      firstName: req.telegramUser.first_name,
      username: req.telegramUser.username
    });
  }


  async function advanceRoomIfDue(code, room) {
    if (!room || room.status !== "in_progress") return room;
    const lastActivity = Number(room.lastCalledAt || room.startedAt || 0);
    if (!lastActivity || Date.now() - lastActivity < 5000) return room;

    const roomRef = db.ref("playBingoRooms/" + code);
    const result = await roomRef.transaction(current => {
      if (!current || current.status !== "in_progress") return;
      const anchor = Number(current.lastCalledAt || current.startedAt || 0);
      if (!anchor || Date.now() - anchor < 5000) return;
      const drawn = Array.isArray(current.drawnNumbers) ? current.drawnNumbers : [];
      const remaining = Array.from({ length: 75 }, (_, index) => index + 1)
        .filter(number => !drawn.includes(number));
      if (!remaining.length) {
        current.status = "completed";
        return current;
      }
      const number = remaining[Math.floor(Math.random() * remaining.length)];
      current.drawnNumbers = drawn.concat(number);
      current.lastCalledNumber = number;
      current.lastCalledAt = Date.now();
      if (current.drawnNumbers.length === 75) current.status = "completed";
      return current;
    });

    if (result.committed) return result.snapshot.val();
    const latest = await roomRef.once("value");
    return latest.val() || room;
  }

  async function readRoom(code) {
    if (!/^[A-F0-9]{8}$/.test(code)) throw new Error("Enter a valid 8-character room code.");
    const snapshot = await db.ref("playBingoRooms/" + code).once("value");
    const room = snapshot.val();
    if (!room) throw new Error("Room not found. Check the code and try again.");
    return room;
  }

  router.post("/api/play-bingo/rooms", requireTelegramAuth, async (req, res) => {
    try {
      const boardNumber = validBoardNumber(req.body && req.body.boardNumber);
      if (!boardNumber) return res.status(400).json({ success: false, error: "Choose a board from 1 to 100." });
      const board = getBoard(boardNumber);
      if (!board) return res.status(400).json({ success: false, error: "That board is unavailable." });

      const telegramId = String(req.telegramUser.id);
      const displayName = await getPlayerName(req);
      let createdRoom = null;

      for (let attempt = 0; attempt < 5 && !createdRoom; attempt += 1) {
        const code = crypto.randomBytes(4).toString("hex").toUpperCase();
        const room = {
          code,
          status: "waiting",
          hostId: telegramId,
          hostName: displayName,
          createdAt: Date.now(),
          players: {
            [telegramId]: {
              telegramId,
              displayName,
              boardNumber,
              card: board.rows,
              joinedAt: Date.now()
            }
          },
          drawnNumbers: [],
          lastCalledNumber: null,
          lastCalledAt: 0,
          winner: null
        };
        const result = await db.ref("playBingoRooms/" + code).transaction(current => current ? undefined : room);
        if (result.committed) createdRoom = result.snapshot.val();
      }

      if (!createdRoom) throw new Error("Could not create a room. Please try again.");
      return res.status(201).json({
        success: true,
        room: makePublicRoom(createdRoom, telegramId)
      });
    } catch (error) {
      console.error("Play Bingo room creation failed:", error);
      return res.status(400).json({ success: false, error: error.message || "Unable to create a room." });
    }
  });

  router.post("/api/play-bingo/rooms/:code/join", requireTelegramAuth, async (req, res) => {
    try {
      const code = normalizeCode(req.params.code);
      const boardNumber = validBoardNumber(req.body && req.body.boardNumber);
      if (!boardNumber) return res.status(400).json({ success: false, error: "Choose a board from 1 to 100." });
      const board = getBoard(boardNumber);
      if (!board) return res.status(400).json({ success: false, error: "That board is unavailable." });

      const telegramId = String(req.telegramUser.id);
      const displayName = await getPlayerName(req);
      const roomRef = db.ref("playBingoRooms/" + code);
      let rejectionReason = null;

      const result = await roomRef.transaction(current => {
        rejectionReason = null;
        if (!current) {
          rejectionReason = "Room not found. Check the code and try again.";
          return;
        }
        if (current.status !== "waiting") {
          rejectionReason = "This room has already started.";
          return;
        }
        const players = current.players || {};
        if (players[telegramId]) return current;
        if (Object.keys(players).length >= 100) {
          rejectionReason = "This room is full.";
          return;
        }
        if (Object.values(players).some(player => Number(player.boardNumber) === boardNumber)) {
          rejectionReason = "That board is already taken in this room. Choose another board.";
          return;
        }
        current.players = players;
        current.players[telegramId] = {
          telegramId,
          displayName,
          boardNumber,
          card: board.rows,
          joinedAt: Date.now()
        };
        return current;
      });

      if (!result.committed) throw new Error(rejectionReason || "Could not join this room.");
      return res.json({
        success: true,
        room: makePublicRoom(result.snapshot.val(), telegramId)
      });
    } catch (error) {
      console.error("Play Bingo room join failed:", error);
      return res.status(400).json({ success: false, error: error.message || "Unable to join this room." });
    }
  });

  router.get("/api/play-bingo/rooms/:code", requireTelegramAuth, async (req, res) => {
    try {
      const code = normalizeCode(req.params.code);
      let room = await readRoom(code);
      const telegramId = String(req.telegramUser.id);
      if (!room.players || !room.players[telegramId]) {
        return res.status(403).json({ success: false, error: "You are not a member of this room." });
      }
      room = await advanceRoomIfDue(code, room);
      return res.json({ success: true, room: makePublicRoom(room, telegramId) });
    } catch (error) {
      return res.status(404).json({ success: false, error: error.message || "Unable to load this room." });
    }
  });

  router.post("/api/play-bingo/rooms/:code/start", requireTelegramAuth, async (req, res) => {
    try {
      const code = normalizeCode(req.params.code);
      const telegramId = String(req.telegramUser.id);
      const roomRef = db.ref("playBingoRooms/" + code);
      let rejectionReason = null;
      const result = await roomRef.transaction(current => {
        rejectionReason = null;
        if (!current) {
          rejectionReason = "Room not found.";
          return;
        }
        if (String(current.hostId) !== telegramId) {
          rejectionReason = "Only the room creator can start the game.";
          return;
        }
        if (current.status !== "waiting") {
          rejectionReason = "This game has already started.";
          return;
        }
        if (Object.keys(current.players || {}).length < 2) {
          rejectionReason = "At least 2 players are needed to start.";
          return;
        }
        current.status = "in_progress";
        current.startedAt = Date.now();
        return current;
      });
      if (!result.committed) throw new Error(rejectionReason || "Unable to start the game.");
      return res.json({ success: true, room: makePublicRoom(result.snapshot.val(), telegramId) });
    } catch (error) {
      return res.status(400).json({ success: false, error: error.message || "Unable to start the game." });
    }
  });

  router.post("/api/play-bingo/rooms/:code/call", requireTelegramAuth, async (req, res) => {
    try {
      const code = normalizeCode(req.params.code);
      const telegramId = String(req.telegramUser.id);
      const roomRef = db.ref("playBingoRooms/" + code);
      let rejectionReason = null;
      const result = await roomRef.transaction(current => {
        rejectionReason = null;
        if (!current || current.status !== "in_progress") {
          rejectionReason = "This game is not active.";
          return;
        }
        if (String(current.hostId) !== telegramId) {
          rejectionReason = "Only the room creator controls the number calls.";
          return;
        }
        const lastCalledAt = Number(current.lastCalledAt || 0);
        if (lastCalledAt && Date.now() - lastCalledAt < 4500) {
          rejectionReason = "Please wait for the next call.";
          return;
        }
        const drawn = Array.isArray(current.drawnNumbers) ? current.drawnNumbers : [];
        const remaining = Array.from({ length: 75 }, (_, index) => index + 1).filter(number => !drawn.includes(number));
        if (!remaining.length) {
          current.status = "completed";
          return current;
        }
        const number = remaining[Math.floor(Math.random() * remaining.length)];
        current.drawnNumbers = drawn.concat(number);
        current.lastCalledNumber = number;
        current.lastCalledAt = Date.now();
        if (current.drawnNumbers.length === 75) current.status = "completed";
        return current;
      });
      if (!result.committed) {
        const latest = await roomRef.once("value");
        const current = latest.val();
        if (current && current.status === "in_progress" && rejectionReason === "Please wait for the next call.") {
          return res.status(429).json({ success: false, error: rejectionReason });
        }
        throw new Error(rejectionReason || "Unable to call the next number.");
      }
      return res.json({ success: true, room: makePublicRoom(result.snapshot.val(), telegramId) });
    } catch (error) {
      return res.status(400).json({ success: false, error: error.message || "Unable to call the next number." });
    }
  });

  router.post("/api/play-bingo/rooms/:code/claim", requireTelegramAuth, async (req, res) => {
    try {
      const code = normalizeCode(req.params.code);
      const telegramId = String(req.telegramUser.id);
      const roomRef = db.ref("playBingoRooms/" + code);
      const before = await roomRef.once("value");
      const roomBefore = before.val();
      if (!roomBefore || roomBefore.status !== "in_progress") throw new Error("This game is not active.");
      const playerBefore = roomBefore.players && roomBefore.players[telegramId];
      if (!playerBefore) throw new Error("You are not a member of this room.");
      if (!hasWinningPattern(playerBefore.card, roomBefore.drawnNumbers || [])) {
        throw new Error("Your board does not have a completed winning line yet.");
      }

      let rejectionReason = null;
      const result = await roomRef.transaction(current => {
        rejectionReason = null;
        if (!current || current.status !== "in_progress") {
          rejectionReason = "This game is no longer active.";
          return;
        }
        if (current.winner) {
          rejectionReason = "A winner has already been confirmed.";
          return;
        }
        const player = current.players && current.players[telegramId];
        if (!player || !hasWinningPattern(player.card, current.drawnNumbers || [])) {
          rejectionReason = "Your winning line could not be verified.";
          return;
        }
        current.winner = {
          telegramId,
          displayName: player.displayName,
          boardNumber: player.boardNumber,
          card: player.card,
          claimedAt: Date.now()
        };
        current.status = "completed";
        return current;
      });
      if (!result.committed) throw new Error(rejectionReason || "Bingo claim could not be verified.");
      return res.json({ success: true, room: makePublicRoom(result.snapshot.val(), telegramId) });
    } catch (error) {
      return res.status(400).json({ success: false, error: error.message || "Bingo claim could not be verified." });
    }
  });

  return router;
}

module.exports = { createRoutes };
