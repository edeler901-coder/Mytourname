const express = require("express");
const { makePublicRoom, createRoomReader } = require("../services/roomService");
const { normalizeCode } = require("../utils/validation");
const { registerRoomRoutes } = require("../controllers/roomController");
const { createPlayerService } = require("../services/playerService");

function createRoutes(dependencies) {
  const { db, requireTelegramAuth, getPlayerDisplayName } = dependencies;
  const router = express.Router();
  const { getPlayerName } = createPlayerService(getPlayerDisplayName);

  const { createPlayBingoEngine } = require("../engine/gameEngine");
  const playBingoEngine = createPlayBingoEngine(db);
  playBingoEngine.start();

  const { readRoom } = createRoomReader(db, playBingoEngine, normalizeCode);

  registerRoomRoutes(router, {
    db, requireTelegramAuth, getPlayerName, readRoom, playBingoEngine
  });

  return router;
}

module.exports = { createRoutes };
