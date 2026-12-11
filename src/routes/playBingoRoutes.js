const express = require("express");
const crypto = require("crypto");
const { getBoard } = require("../domain/bingo/boardCatalog");

const LETTERS = ["B", "I", "N", "G", "O"];

const PLAY_BINGO_STAKE = 10;

async function chargePlayBingoStake(db, telegramId, gameId) {
  const playerRef = db.ref("players/" + telegramId);
  const paymentId = "play_bingo_" + gameId + "_" + telegramId;
  let reason = null;
  const paymentCreatedAt = Date.now();
  const result = await playerRef.transaction(player => {
    reason = null;
    if (!player) { reason = "wallet_missing_in_transaction"; return null; }
    player.playBingoPayments = player.playBingoPayments || {};
    const prior = player.playBingoPayments[paymentId];
    if (prior && prior.status === "completed" && Number(prior.amount) === PLAY_BINGO_STAKE) return player;
    const balance = Number(player.balance);
    const bonusBalance = Number(player.bonusBalance || 0);
    if (!Number.isFinite(balance) || !Number.isFinite(bonusBalance) || balance < 0 || bonusBalance < 0) {
      reason = "Your wallet balance is invalid."; return;
    }
    if (balance + bonusBalance < PLAY_BINGO_STAKE) {
      reason = "Insufficient balance. Play Bingo costs 10 Br per cartela.";
      return;
    }
    const mainPaid = Math.min(balance, PLAY_BINGO_STAKE);
    const bonusPaid = PLAY_BINGO_STAKE - mainPaid;
    player.balance = balance - mainPaid;
    player.bonusBalance = bonusBalance - bonusPaid;
    player.playBingoPayments[paymentId] = {
      type: "play_bingo_cartela_stake", amount: PLAY_BINGO_STAKE,
      mainBalancePaid: mainPaid, bonusBalancePaid: bonusPaid,
      gameId, status: "completed", createdAt: paymentCreatedAt
    };
    return player;
  });
  const latest = (await playerRef.once("value")).val();
  const payment = latest && latest.playBingoPayments && latest.playBingoPayments[paymentId];
  if (!payment || payment.status !== "completed" || Number(payment.amount) !== PLAY_BINGO_STAKE) {
    throw new Error(reason || "Could not charge the 10 Br cartela stake. No cartela was reserved.");
  }
  return {
    paymentId,
    newlyCharged: Number(payment.createdAt) === paymentCreatedAt,
    balance: Number(latest.balance),
    bonusBalance: Number(latest.bonusBalance || 0)
  };
}

async function refundPlayBingoStake(db, telegramId, paymentId) {
  if (!paymentId) return;
  const playerRef = db.ref("players/" + telegramId);
  await playerRef.transaction(player => {
    if (!player || !player.playBingoPayments || !player.playBingoPayments[paymentId]) return;
    const payment = player.playBingoPayments[paymentId];
    if (payment.status !== "completed") return player;
    player.balance = Number(player.balance || 0) + Number(payment.mainBalancePaid || 0);
    player.bonusBalance = Number(player.bonusBalance || 0) + Number(payment.bonusBalancePaid || 0);
    payment.status = "refunded";
    payment.refundedAt = Date.now();
    return player;
  });
}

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
  return false;
}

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
    if (!room) return room;
    const roomRef = db.ref("playBingoRooms/" + code);
    const result = await roomRef.transaction(current => {
      if (!current) return;
      const now = Date.now();
      if (current.status === "completed") {
        if (!Number(current.resultDisplayUntil || 0)) {
          current.claimWindowEndsAt = Number(current.claimWindowEndsAt || now);
          current.resultDisplayUntil = now + 5000;
          return current;
        }
        const resetAt = Number(current.resultDisplayUntil || 0);
        if (resetAt && now >= resetAt) {
          current.lastResult = {
            winners: Array.isArray(current.winners) ? current.winners : (current.winner ? [current.winner] : []),
            noWinner: !(Array.isArray(current.winners) && current.winners.length) && !current.winner,
            completedAt: now
          };
          current.status = "waiting";
          current.gameId = crypto.randomUUID();
          current.players = {};
          current.drawnNumbers = [];
          current.lastCalledNumber = null;
          current.lastCalledAt = 0;
          current.startedAt = 0;
          current.countdownEndsAt = 0;
          current.winner = null;
          current.winners = [];
          current.claimWindowEndsAt = 0;
          current.resultDisplayUntil = 0;
        }
        return current;
      }
      if (current.status === "countdown") {
        const playerCount = Object.keys(current.players || {}).length;
        if (playerCount < 2) {
          current.status = "waiting";
          current.countdownEndsAt = 0;
          return current;
        }

        // Older/incomplete room records can have a missing or malformed
        // deadline. The client displays those as 00, so recover by starting
        // immediately instead of leaving the shared room stuck forever.
        let end = Number(current.countdownEndsAt);
        if (Number.isFinite(end) && end > 0 && end < 1000000000000) {
          end *= 1000; // tolerate Unix timestamps stored in seconds
          current.countdownEndsAt = end;
        }
        const deadlineInvalid = !Number.isFinite(end) || end <= 0;
        if (deadlineInvalid || now >= end) {
          // Start and publish the first call in the same atomic transaction.
          const drawn = Array.isArray(current.drawnNumbers) ? current.drawnNumbers : [];
          const remaining = Array.from({length:75}, (_,i)=>i+1).filter(n=>!drawn.includes(n));
          current.status = "in_progress";
          current.startedAt = now;
          current.countdownEndsAt = 0;
          if (remaining.length) {
            const number = remaining[Math.floor(Math.random() * remaining.length)];
            current.drawnNumbers = drawn.concat(number);
            current.lastCalledNumber = number;
            current.lastCalledAt = now;
          } else {
            current.status = "completed";
            current.claimWindowEndsAt = now;
            current.resultDisplayUntil = now + 5000;
          }
          console.log("Play Bingo countdown advanced.", {
            reason: deadlineInvalid ? "missing_or_invalid_deadline" : "deadline_reached",
            playerCount,
            firstCall: current.lastCalledNumber || null,
            gameId: current.gameId || null
          });
        }
        return current;
      }
      if (current.status !== "in_progress") return;
      const anchor = Number(current.lastCalledAt || current.startedAt || 0);
      if (!anchor || now - anchor < 5000) return;
      const drawn = Array.isArray(current.drawnNumbers) ? current.drawnNumbers : [];
      const remaining = Array.from({length:75}, (_,i)=>i+1).filter(n=>!drawn.includes(n));
      if (!remaining.length) {
        current.status = "completed";
        current.claimWindowEndsAt = now;
        current.resultDisplayUntil = now + 5000;
        return current;
      }
      const number=remaining[Math.floor(Math.random()*remaining.length)];
      current.drawnNumbers=drawn.concat(number);
      current.lastCalledNumber=number;
      current.lastCalledAt=now;
      if (current.drawnNumbers.length === 75) {
        current.status = "completed";
        current.claimWindowEndsAt = now;
        current.resultDisplayUntil = now + 5000;
      }
      return current;
    });
    if(result.committed) return result.snapshot.val();
    const latest=await roomRef.once("value");
    return latest.val() || room;
  }

  let engineTimer = null;

  function scheduleEngineTick() {
    if (engineTimer) return;
    engineTimer = setTimeout(async () => {
      engineTimer = null;
      try {
        const roomRef = db.ref("playBingoRooms/shared");
        const snapshot = await roomRef.once("value");
        const room = snapshot.val();
        if (room && ["countdown", "in_progress", "completed"].includes(room.status)) {
          await advanceRoomIfDue("shared", room);
        }
      } catch (error) {
        console.error("Play Bingo game engine tick failed:", error);
      } finally {
        // Keep the one-second engine loop alive even while the room is waiting.
        // This prevents a join racing with a timer that just observed "waiting".
        scheduleEngineTick();
      }
    }, 1000);
  }

  // Resume the shared game engine after a server restart.
  scheduleEngineTick();

  async function readRoom(code) {
    if (normalizeCode(code) !== "SHARED") throw new Error("Play Bingo uses one shared room.");
    const snapshot = await db.ref("playBingoRooms/shared").once("value");
    let room = snapshot.val();
    if (!room) throw new Error("The shared room is waiting for players.");
    // The room read is also a safety-net game tick: if the countdown has
    // expired, advance it even if the background timer missed its tick.
    if (["countdown", "in_progress", "completed"].includes(room.status)) {
      room = await advanceRoomIfDue("shared", room);
    }
    return room;
  }

  router.post("/api/play-bingo/rooms/:code/join", requireTelegramAuth, async (req, res) => {
    let paymentId = null;
    let charged = false;
    try {
      if (normalizeCode(req.params.code) !== "SHARED") {
        return res.status(404).json({success:false,error:"Play Bingo uses one shared room."});
      }
      const boardNumber=validBoardNumber(req.body && req.body.boardNumber);
      if(!boardNumber) return res.status(400).json({success:false,error:"Choose a board from 1 to 100."});
      const board=getBoard(boardNumber);
      if(!board) return res.status(400).json({success:false,error:"That board is unavailable."});
      const telegramId=String(req.telegramUser.id);
      const displayName=await getPlayerName(req);
      const roomRef=db.ref("playBingoRooms/shared");
      const candidateGameId=crypto.randomUUID();
      const initialized=await roomRef.transaction(current=>{
        if(current && current.status==="completed") return;
        const room=current || {
          code:"SHARED",status:"waiting",createdAt:Date.now(),players:{},
          drawnNumbers:[],lastCalledNumber:null,lastCalledAt:0,
          countdownEndsAt:0,startedAt:0,winner:null
        };
        if(!room.gameId) room.gameId=candidateGameId;
        return room;
      });
      if(!initialized.committed) throw new Error("The current game has finished. Please try again.");
      const gameId=initialized.snapshot.val().gameId;
      const existingPlayer=initialized.snapshot.val().players &&
        initialized.snapshot.val().players[telegramId];
      if(!existingPlayer) {
        const payment=await chargePlayBingoStake(db,telegramId,gameId);
        paymentId=payment.paymentId;
        charged=payment.newlyCharged;
      }

      let rejectionReason=null;
      const result=await roomRef.transaction(current=>{
        rejectionReason=null;
        if(current && current.status==="completed") {
          rejectionReason="The current game has finished."; return;
        }
        // Re-create the permanent shared room inside this same transaction if
        // another request/reset cleared it after the initial read.
        const room=current || {
          code:"SHARED",status:"waiting",createdAt:Date.now(),gameId,
          players:{},drawnNumbers:[],lastCalledNumber:null,lastCalledAt:0,
          countdownEndsAt:0,startedAt:0,winner:null
        };
        if(!room.gameId) room.gameId=gameId;
        if(room.status!=="waiting" && room.status!=="countdown") {
          rejectionReason="The game has already started. Please join the next game."; return;
        }
        const players=room.players || {};
        if(players[telegramId]) {
          if(room.status==="countdown" && Date.now() >= Number(room.countdownEndsAt || 0)) {
            rejectionReason="Cartelas are locked because the countdown has finished."; return;
          }
          if(room.status!=="waiting" && room.status!=="countdown") {
            rejectionReason="Cartelas can only be changed before the game starts."; return;
          }
          if(Object.values(players).some(player=>String(player.telegramId)!==telegramId && Number(player.boardNumber)===boardNumber)) {
            rejectionReason="That board is already taken. Choose another board."; return;
          }
          players[telegramId]={...players[telegramId],displayName,boardNumber,card:board.rows};
          room.players=players;
          return room;
        }
        if(Object.keys(players).length>=100) { rejectionReason="The shared room is full."; return; }
        if(Object.values(players).some(player=>Number(player.boardNumber)===boardNumber)) {
          rejectionReason="That board is already taken. Choose another board."; return;
        }
        room.players=players;
        room.players[telegramId]={telegramId,displayName,boardNumber,card:board.rows,joinedAt:Date.now()};
        if(Object.keys(room.players).length>=2 && room.status==="waiting") {
          room.status="countdown";
          room.countdownEndsAt=Date.now()+30000;
        }
        return room;
      });
      if(!result.committed) throw new Error(rejectionReason || "Could not join the shared room.");
      scheduleEngineTick();
      const playerSnapshot=await db.ref("players/"+telegramId).once("value");
      const playerAccount=playerSnapshot.val() || {};
      return res.json({
        success:true,room:makePublicRoom(result.snapshot.val(),telegramId),
        stake: existingPlayer ? 0 : PLAY_BINGO_STAKE,
        balance: Number(playerAccount.balance || 0),
        bonusBalance: Number(playerAccount.bonusBalance || 0)
      });
    } catch(error) {
      if(charged) {
        try { await refundPlayBingoStake(db,String(req.telegramUser.id),paymentId); }
        catch(refundError) { console.error("Play Bingo stake refund failed:",refundError); }
      }
      console.error("Play Bingo shared-room join failed:",error);
      return res.status(400).json({success:false,error:error.message || "Unable to join Play Bingo."});
    }
  });

  router.get("/api/play-bingo/rooms/:code", requireTelegramAuth, async (req, res) => {
    try {
      const code = normalizeCode(req.params.code);
      const room = await readRoom(code);
      const telegramId = String(req.telegramUser.id);
      if (room.status !== "waiting" && (!room.players || !room.players[telegramId])) {
        return res.status(403).json({ success: false, error: "You are not a member of this room." });
      }
      return res.json({ success: true, room: makePublicRoom(room, telegramId) });
    } catch (error) {
      return res.status(404).json({ success: false, error: error.message || "Unable to load this room." });
    }
  });

  router.post("/api/play-bingo/rooms/:code/claim", requireTelegramAuth, async (req, res) => {
    try {
      const code = normalizeCode(req.params.code);
      const telegramId = String(req.telegramUser.id);
      if (code !== "SHARED") throw new Error("Play Bingo uses one shared room.");
      const roomRef = db.ref("playBingoRooms/shared");
      const before = await roomRef.once("value");
      const roomBefore = before.val();
      if (!roomBefore || (roomBefore.status !== "in_progress" &&
          !(roomBefore.status === "completed" && Date.now() <= Number(roomBefore.claimWindowEndsAt || 0)))) {
        throw new Error("This game is not accepting Bingo claims.");
      }
      const playerBefore = roomBefore.players && roomBefore.players[telegramId];
      if (!playerBefore) throw new Error("You are not a member of this room.");
      if (!hasWinningPattern(playerBefore.card, roomBefore.drawnNumbers || [])) {
        throw new Error("Your board does not have a completed winning line yet.");
      }

      let rejectionReason = null;
      const result = await roomRef.transaction(current => {
        rejectionReason = null;
        if (!current || (current.status !== "in_progress" &&
          !(current.status === "completed" && Date.now() <= Number(current.claimWindowEndsAt || 0)))) {
          rejectionReason = "This game is no longer accepting Bingo claims.";
          return;
        }
        const player = current.players && current.players[telegramId];
        if (!player || !hasWinningPattern(player.card, current.drawnNumbers || [])) {
          rejectionReason = "Your winning line could not be verified.";
          return;
        }
        const winners = Array.isArray(current.winners) ? current.winners : (current.winner ? [current.winner] : []);
        if (winners.some(winner => String(winner.telegramId) === telegramId)) {
          rejectionReason = "Your Bingo claim has already been received.";
          return;
        }
        const claimedAt = Date.now();
        winners.push({
          telegramId,
          displayName: player.displayName,
          boardNumber: player.boardNumber,
          card: player.card,
          claimedAt
        });
        current.winners = winners;
        if (!current.winner) current.winner = winners[0];
        if (current.status !== "completed") {
          current.status = "completed";
          current.claimWindowEndsAt = claimedAt + 1500;
          current.resultDisplayUntil = claimedAt + 5000;
        }
        return current;
      });
      if (!result.committed) throw new Error(rejectionReason || "Bingo claim could not be verified.");
      scheduleEngineTick();
      return res.json({ success: true, room: makePublicRoom(result.snapshot.val(), telegramId) });
    } catch (error) {
      return res.status(400).json({ success: false, error: error.message || "Bingo claim could not be verified." });
    }
  });

  return router;
}

module.exports = { createRoutes };
