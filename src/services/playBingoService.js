const crypto = require("crypto");

const MATCH_PATH = "playBingo/currentMatch";
const DRAW_INTERVAL_MS = 4000;

function validCalledNumbers(numbers) {
  if (!Array.isArray(numbers) || numbers.length > 75) return false;
  const seen = new Set();
  for (const number of numbers) {
    if (!Number.isInteger(number) || number < 1 || number > 75 || seen.has(number)) {
      return false;
    }
    seen.add(number);
  }
  return true;
}

function isFourCornersWinner(board, calledNumbers) {
  if (!Array.isArray(board?.rows) || board.rows.length !== 5 ||
      board.rows.some(row => !Array.isArray(row) || row.length !== 5)) return false;
  const called = new Set(calledNumbers);
  const corners = [
    board.rows[0][0],
    board.rows[0][4],
    board.rows[4][0],
    board.rows[4][4]
  ];
  return corners.every(number =>
    Number.isInteger(Number(number)) &&
    Number(number) >= 1 &&
    Number(number) <= 75 &&
    called.has(Number(number))
  );
}

function validateMatch(match) {
  if (!validCalledNumbers(match.calledNumbers || [])) return "invalid_called_numbers";
  const participants = match.participants || {};
  let boardCount = 0;

  for (const [playerId, player] of Object.entries(participants)) {
    if (!player || !Array.isArray(player.boardNumbers) || !player.boards) {
      return "invalid_player_boards";
    }
    const uniqueBoards = new Set();
    for (const rawNumber of player.boardNumbers) {
      const number = Number(rawNumber);
      const board = player.boards[number];
      if (!Number.isInteger(number) || number < 1 || number > 200 ||
          uniqueBoards.has(number) || !board?.rows ||
          !Array.isArray(board.rows) || board.rows.length !== 5 ||
          board.rows.some(row => !Array.isArray(row) || row.length !== 5) ||
          match.usedBoards?.[String(number)] !== playerId) {
        return "invalid_player_boards";
      }
      uniqueBoards.add(number);
      boardCount += 1;
    }
  }

  return boardCount > 0 ? null : "no_selected_boards";
}

let playBingoStartSchedulerStarted = false;

async function startCurrentMatchIfDue(db, now = Date.now()) {
  const ref = db.ref(MATCH_PATH);
  let event = null;

  const result = await ref.transaction(match => {
    event = null;
    if (!match || match.state?.status !== "countdown" ||
        now < Number(match.state.countdownEndsAt || 0)) return;

    if (Object.keys(match.participants || {}).length < 2) {
      match.state.status = "waiting";
      match.state.countdownEndsAt = null;
      event = "returned_to_waiting";
      return match;
    }

    const totalCartelas = Object.values(match.participants || {}).reduce(
      (total, player) => total + (player.boardNumbers || []).length, 0
    );
    match.state.status = "inprogress";
    match.state.startedAt = now;
    match.state.lastCallAt = null;
    match.state.nextDrawAt = now + DRAW_INTERVAL_MS;
    match.state.totalCartelas = totalCartelas;
    match.state.currentCall = null;
    match.state.calledNumbers = [];
    match.state.winner = null;
    match.state.winningPrize = 0;
    match.calledNumbers = [];
    match.state.markedNumbers = {};
    event = "started";
    return match;
  });

  const saved = result.snapshot.val();
  if (result.committed && event) {
    console.info("[PB_START_SCHEDULER]", JSON.stringify({
      matchId: saved?.info?.matchId || null,
      event,
      status: saved?.state?.status || null
    }));
  }
  return { committed: result.committed, outcome: event || "not_due", match: saved || null };
}

function startPlayBingoStartScheduler(db) {
  if (playBingoStartSchedulerStarted) return;
  playBingoStartSchedulerStarted = true;

  let checkInProgress = false;
  const check = async () => {
    if (checkInProgress) return;
    checkInProgress = true;
    try {
      await startCurrentMatchIfDue(db);
      await processCurrentMatch(db);
    } catch (error) {
      console.error("[PB_SERVER_GAME_LOOP] check failed:", error.message);
    } finally {
      checkInProgress = false;
    }
  };

  console.info("Play Bingo server game loop started (1-second checks; 4-second number interval).");
  check();
  setInterval(check, 1000);
}

async function processCurrentMatch(db, now = Date.now()) {
  const ref = db.ref(MATCH_PATH);
  let event = null;

  const result = await ref.transaction(match => {
    event = null;
    if (!match || !match.state) return;

    if (match.state.status === "countdown" &&
        now >= Number(match.state.countdownEndsAt || 0)) {
      if (Object.keys(match.participants || {}).length < 2) {
        match.state.status = "waiting";
        match.state.countdownEndsAt = null;
        event = "returned_to_waiting";
        return match;
      }

      const totalCartelas = Object.values(match.participants || {}).reduce(
        (total, player) => total + (player.boardNumbers || []).length, 0
      );
      match.state.status = "inprogress";
      match.state.startedAt = now;
      match.state.lastCallAt = null;
      match.state.nextDrawAt = now + DRAW_INTERVAL_MS;
      match.state.totalCartelas = totalCartelas;
      match.state.currentCall = null;
      match.state.calledNumbers = [];
      match.state.winner = null;
      match.state.winningPrize = 0;
      match.calledNumbers = [];
      match.state.markedNumbers = {};
      event = "started";
      return match;
    }

    if (match.state.status !== "inprogress" ||
        Number(match.state.nextDrawAt || 0) > now) return;

    const invalidState = validateMatch(match);
    if (invalidState) {
      match.state.status = "cancelled";
      match.state.completedAt = now;
      match.state.cancelReason = invalidState;
      match.state.nextDrawAt = null;
      event = "cancelled_invalid_state";
      return match;
    }

    const calledNumbers = match.calledNumbers.slice();
    if (calledNumbers.length >= 75) {
      match.state.status = "completed";
      match.state.completedAt = now;
      match.state.winner = null;
      match.state.winningPrize = 0;
      match.state.nextDrawAt = null;
      event = "completed_without_winner";
      return match;
    }

    const calledSet = new Set(calledNumbers);
    const remaining = [];
    for (let number = 1; number <= 75; number += 1) {
      if (!calledSet.has(number)) remaining.push(number);
    }

    const drawnNumber = remaining[crypto.randomInt(remaining.length)];
    calledNumbers.push(drawnNumber);
    match.calledNumbers = calledNumbers;
    match.state.calledNumbers = calledNumbers;
    match.state.currentCall = drawnNumber;
    match.state.lastCallAt = now;
    match.state.nextDrawAt = now + DRAW_INTERVAL_MS;

    const winners = [];
    const called = new Set(calledNumbers);
    for (const [playerId, player] of Object.entries(match.participants || {})) {
      for (const rawBoardNumber of player.boardNumbers || []) {
        const boardNumber = Number(rawBoardNumber);
        const board = player.boards?.[boardNumber];
        if (!board) continue;

        const marked = [];
        for (const row of board.rows) {
          for (const value of row) {
            if (Number(value) === 0 || called.has(Number(value))) marked.push(Number(value));
          }
        }
        match.state.markedNumbers[playerId] = match.state.markedNumbers[playerId] || {};
        match.state.markedNumbers[playerId][boardNumber] = marked;

        if (isFourCornersWinner(board, calledNumbers)) {
          winners.push({
            telegramId: playerId,
            displayName: player.displayName || "Player",
            boardNumber,
            winningPattern: "four_corners"
          });
        }
      }
    }

    if (winners.length) {
      const winner = winners[crypto.randomInt(winners.length)];
      match.state.status = "completed";
      match.state.winner = { ...winner, calledNumber: drawnNumber, wonAt: now };
      match.state.completedAt = now;
      match.state.winningPrize = 0;
      match.state.nextDrawAt = null;
      event = "winner";
      return match;
    }

    event = "number_called";
    return match;
  });

  const saved = result.snapshot.val();
  if (result.committed && saved?.info?.matchId &&
      ["completed", "cancelled"].includes(saved.state?.status)) {
    await db.ref("playBingo/history/" + saved.info.matchId).set({
      matchId: saved.info.matchId,
      status: saved.state.status,
      winner: saved.state.winner || null,
      winningPrize: 0,
      prizePool: 0,
      houseAmount: 0,
      completedAt: saved.state.completedAt,
      playerCount: Object.keys(saved.participants || {}).length
    });
  }

  if (event) {
    console.info("[PB_SINGLE_MATCH]", JSON.stringify({
      matchId: saved?.info?.matchId || null,
      event,
      playerCount: Object.keys(saved?.participants || {}).length,
      calledCount: (saved?.calledNumbers || []).length,
      status: saved?.state?.status || null
    }));
  }

  return {
    success: true,
    committed: result.committed,
    outcome: event || "not_due",
    match: saved || null
  };
}

module.exports = {
  DRAW_INTERVAL_MS,
  isFourCornersWinner,
  validateMatch,
  startCurrentMatchIfDue,
  startPlayBingoStartScheduler,
  processCurrentMatch
};
