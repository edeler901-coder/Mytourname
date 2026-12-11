function makePublicRoom(room, viewerId) {
  const players = Object.values(room.players || {});
  const viewer = (room.players || {})[String(viewerId)];
  return {
    code: "SHARED",
    status: room.status,
    hostName: room.hostName,
    playerCount: players.length,
    players: players.map(player => ({
      displayName: player.displayName,
      boardNumber: player.boardNumber,
      isHost: false
    })),
    drawnNumbers: Array.isArray(room.drawnNumbers) ? room.drawnNumbers : [],
    lastCalledNumber: room.lastCalledNumber || null,
    lastCalledAt: Number(room.lastCalledAt || 0),
    startedAt: Number(room.startedAt || 0),
    countdownEndsAt: Number(room.countdownEndsAt || 0),
    winner: room.winner ? {
      displayName: room.winner.displayName,
      boardNumber: room.winner.boardNumber,
      card: room.winner.card,
      claimedAt: room.winner.claimedAt,
      isYou: String(room.winner.telegramId) === String(viewerId)
    } : null,
    winners: Array.isArray(room.winners) ? room.winners.map(winner => ({
      displayName: winner.displayName,
      boardNumber: winner.boardNumber,
      card: winner.card,
      claimedAt: winner.claimedAt,
      isYou: String(winner.telegramId) === String(viewerId)
    })) : (room.winner ? [{
      displayName: room.winner.displayName,
      boardNumber: room.winner.boardNumber,
      card: room.winner.card,
      claimedAt: room.winner.claimedAt,
      isYou: String(room.winner.telegramId) === String(viewerId)
    }] : []),
    claimWindowEndsAt: Number(room.claimWindowEndsAt || 0),
    isHost: false,
    ownBoardNumber: viewer ? viewer.boardNumber : null,
    ownCard: viewer ? viewer.card : null
  };
}


function createRoomReader(db, playBingoEngine, normalizeCode) {
  async function readRoom(code) {
    if (normalizeCode(code) !== "SHARED") {
      throw new Error("Play Bingo uses one shared room.");
    }
    await playBingoEngine.advanceRoomIfDue("SHARED");
    const snapshot = await db.ref("playBingoRooms/shared").once("value");
    const room = snapshot.val();
    if (!room) throw new Error("The shared room is waiting for players.");
    return room;
  }

  return { readRoom };
}

module.exports = { makePublicRoom, createRoomReader };
