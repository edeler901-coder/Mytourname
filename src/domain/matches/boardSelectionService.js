const { getDatabase } = require("../../config/firebase");
const { TOURNAMENT } = require("../../config/tournament");
const { isValidBoardNumber } = require("../bingo/boardRules");
const { matchPath } = require("../tournament/paths");
const { DRAW_INTERVAL_MS } = require("./bingoEngine");

async function selectBoard({ tournamentDate, matchId, playerId, boardNumber }) {
  if (!isValidBoardNumber(boardNumber)) {
    throw new Error("Choose a board numbered 1 to 100.");
  }

  const ref = getDatabase().ref(matchPath(tournamentDate, matchId));
  let failure = null;

  const result = await ref.transaction(match => {
    failure = null;
    if (!match) {
      failure = "match_missing";
      return;
    }

    if (match.status !== "board_selection") {
      failure = "selection_closed";
      return;
    }

    if (Date.now() >= Number(match.boardSelectionEndsAt || 0)) {
      failure = "selection_expired";
      return;
    }

    if (!match.players || !match.players[playerId]) {
      failure = "not_assigned";
      return;
    }

    match.boardSelections = match.boardSelections || {};
    match.playerBoards = match.playerBoards || {};

    const existingBoard = match.playerBoards[playerId];
    if (existingBoard) {
      if (Number(existingBoard) === boardNumber) return match;
      failure = "already_selected";
      return;
    }

    const owner = match.boardSelections[String(boardNumber)];
    if (owner && owner !== playerId) {
      failure = "board_taken";
      return;
    }

    match.boardSelections[String(boardNumber)] = playerId;
    match.playerBoards[playerId] = boardNumber;
    return match;
  });

  const savedMatch = result.snapshot.val();
  const alreadySavedSameBoard = savedMatch && savedMatch.playerBoards &&
    Number(savedMatch.playerBoards[playerId]) === boardNumber;

  if (!result.committed && !alreadySavedSameBoard) {
    const messages = {
      match_missing: "Match not found.",
      selection_closed: "Board selection is not open.",
      selection_expired: "The 100-second board-selection window has ended.",
      not_assigned: "You are not assigned to this match.",
      already_selected: "You have already selected a board.",
      board_taken: "That board has already been selected by another player."
    };
    throw new Error(messages[failure] || "Board selection failed.");
  }

  return {
    success: true,
    boardNumber,
    match: result.snapshot.val()
  };
}

async function openBoardSelection(tournamentDate, matchId) {
  const ref = getDatabase().ref(matchPath(tournamentDate, matchId));
  const now = Date.now();
  let outcome = "unknown";

  const result = await ref.transaction(match => {
    outcome = "unknown";
    if (!match) {
      outcome = "missing";
      return;
    }
    if (match.status === "board_selection" || match.status === "in_progress" || match.status === "completed") {
      outcome = "already_open";
      return match;
    }
    if (match.status !== "scheduled" || now < Number(match.scheduledAt)) {
      outcome = "not_due";
      return match;
    }

    match.status = "board_selection";
    match.boardSelectionStartedAt = now;
    match.boardSelectionEndsAt = now + TOURNAMENT.BOARD_SELECTION_SECONDS * 1000;
    outcome = "opened";
    return match;
  });

  return { success: outcome === "opened" || outcome === "already_open", outcome, match: result.snapshot.val() };
}

async function startMatchAfterSelection(tournamentDate, matchId) {
  const ref = getDatabase().ref(matchPath(tournamentDate, matchId));
  const now = Date.now();
  let outcome = "unknown";

  const result = await ref.transaction(match => {
    outcome = "unknown";
    if (!match) {
      outcome = "missing";
      return;
    }
    if (match.status === "in_progress" || match.status === "completed") {
      outcome = "already_started";
      return match;
    }
    if (match.status !== "board_selection" || now < Number(match.boardSelectionEndsAt || 0)) {
      outcome = "not_due";
      return match;
    }

    const playerBoards = match.playerBoards || {};
    if (Object.keys(playerBoards).length === 0) {
      match.status = "cancelled";
      match.cancelReason = "no_players_selected_boards";
      match.gameFinishedAt = now;
      outcome = "cancelled_empty";
      return match;
    }

    match.status = "in_progress";
    match.gameStartedAt = now;
    match.nextDrawAt = now + DRAW_INTERVAL_MS;
    outcome = "started";
    return match;
  });

  return { success: outcome === "started" || outcome === "already_started", outcome, match: result.snapshot.val() };
}

module.exports = { selectBoard, openBoardSelection, startMatchAfterSelection };
