(() => {
  const telegram = window.Telegram && window.Telegram.WebApp;
  const apiUrl = window.location.origin;
  const choices = document.getElementById("boardChoices");
  const preview = document.getElementById("boardPreview");
  const selectedLabel = document.getElementById("selectedBoardNumber");
  const previewLabel = document.getElementById("previewBoardLabel");
  const message = document.getElementById("selectionMessage");
  const roomActions = document.getElementById("roomActions");
  const roomActionMessage = document.getElementById("roomActionMessage");
  const cache = new Map();
  let selectedBoard = null;
  let currentRoomCode = null;
  let currentRoom = null;
  let pollTimer = null;
  let callTimer = null;
  let requestId = 0;
  let markedNumbers = new Set();
  let callRequestRunning = false;

  if (telegram) {
    telegram.ready();
    telegram.expand();
  }

  function authHeaders(json) {
    const headers = {};
    if (json) headers["Content-Type"] = "application/json";
    if (telegram && telegram.initData) headers["X-Telegram-Init-Data"] = telegram.initData;
    return headers;
  }

  async function apiRequest(path, options) {
    const response = await fetch(apiUrl + path, options || {});
    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.error || "The request could not be completed.");
    }
    return data;
  }

  function renderPreview(card, number) {
    if (!card || !Array.isArray(card.rows) || card.rows.length !== 5) {
      throw new Error("The board preview has an invalid format.");
    }
    const fragment = document.createDocumentFragment();
    card.rows.forEach((row, rowIndex) => row.forEach((value, columnIndex) => {
      const cell = document.createElement("span");
      const free = rowIndex === 2 && columnIndex === 2;
      cell.className = "board-preview-cell" + (free ? " free" : "");
      cell.textContent = free ? "★" : String(value);
      fragment.appendChild(cell);
    }));
    preview.replaceChildren(fragment);
    previewLabel.textContent = "BOARD #" + number;
  }

  async function chooseBoard(number) {
    selectedBoard = number;
    selectedLabel.textContent = "#" + number;
    message.textContent = "Loading board #" + number + " preview…";
    roomActions.hidden = true;
    document.getElementById("roomActionMessage").textContent = "Create a room or enter a friend's room code.";
    choices.querySelectorAll("button").forEach(item => {
      const active = Number(item.dataset.board) === number;
      item.classList.toggle("selected", active);
      item.setAttribute("aria-pressed", active ? "true" : "false");
    });

    if (cache.has(number)) {
      renderPreview(cache.get(number), number);
      message.textContent = "Board #" + number + " selected.";
      document.getElementById("joinButton").disabled = false;
      return;
    }

    const currentRequest = ++requestId;
    try {
      if (!telegram || !telegram.initData) {
        throw new Error("Open Play Bingo from the Bingo Champions Telegram bot.");
      }
      const data = await apiRequest("/api/player/board/" + number, {
        headers: authHeaders(false)
      });
      if (!data.board) throw new Error("Could not load this board.");
      cache.set(number, data.board);
      if (currentRequest === requestId && selectedBoard === number) {
        renderPreview(data.board, number);
        message.textContent = "Board #" + number + " selected.";
        document.getElementById("joinButton").disabled = false;
      }
    } catch (error) {
      if (currentRequest === requestId) {
        document.getElementById("joinButton").disabled = true;
        message.textContent = error.message;
        preview.replaceChildren(Object.assign(document.createElement("p"), {
          className: "selection-preview-empty",
          textContent: "Board preview unavailable."
        }));
        previewLabel.textContent = "BOARD #" + number;
      }
    }
  }

  function showScreen(screen) {
    document.getElementById("boardPicker").hidden = screen !== "picker";
    document.getElementById("roomLobby").hidden = screen !== "lobby";
    document.getElementById("gameRoom").hidden = screen !== "game";
  }

  function stopRoomTimers() {
    if (pollTimer) clearInterval(pollTimer);
    if (callTimer) clearInterval(callTimer);
    pollTimer = null;
    callTimer = null;
    callRequestRunning = false;
  }

  function startRoomPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(refreshRoom, 2000);
  }

  function renderLobby(room) {
    showScreen("lobby");
    document.getElementById("lobbyRoomCode").textContent = room.code;
    document.getElementById("lobbyPlayerCount").textContent =
      room.playerCount + (room.playerCount === 1 ? " PLAYER" : " PLAYERS");
    const list = document.getElementById("lobbyPlayers");
    list.replaceChildren();
    (room.players || []).forEach(player => {
      const row = document.createElement("div");
      row.className = "room-player-row";
      const name = document.createElement("strong");
      name.textContent = player.displayName || "Player";
      const detail = document.createElement("span");
      detail.textContent = (player.isHost ? "HOST · " : "") + "BOARD #" + player.boardNumber;
      row.append(name, detail);
      list.appendChild(row);
    });

    const start = document.getElementById("startRoomButton");
    start.disabled = !room.isHost || room.playerCount < 2;
    start.textContent = room.isHost ? "START GAME" : "WAITING FOR HOST";
    document.getElementById("lobbyMessage").textContent = room.isHost
      ? (room.playerCount < 2 ? "Share the room code. You need at least one more player to start." : "Everyone is ready. You can start the game.")
      : "You are in the room. Waiting for the host to start the game.";
  }

  function letterFor(number) {
    return number <= 15 ? "B" : number <= 30 ? "I" : number <= 45 ? "N" : number <= 60 ? "G" : "O";
  }

  function renderCalledNumbers(drawnNumbers) {
    const board = document.getElementById("calledNumbersBoard");
    const key = (drawnNumbers || []).join(",");
    if (board.dataset.callsKey === key) return;
    board.dataset.callsKey = key;
    const called = new Set((drawnNumbers || []).map(Number));
    const fragment = document.createDocumentFragment();
    for (let row = 0; row < 15; row += 1) {
      for (let column = 0; column < 5; column += 1) {
        const number = column * 15 + row + 1;
        const cell = document.createElement("div");
        cell.className = "called-number" + (called.has(number) ? " called" : "");
        cell.textContent = String(number);
        fragment.appendChild(cell);
      }
    }
    board.replaceChildren(fragment);
  }

  function renderRecentCalls(drawnNumbers) {
    const container = document.getElementById("recentCalls");
    const key = (drawnNumbers || []).join(",");
    if (container.dataset.callsKey === key) return;
    container.dataset.callsKey = key;
    container.replaceChildren();
    (drawnNumbers || []).slice(-5).reverse().forEach(number => {
      const item = document.createElement("span");
      item.className = "recent-call recent-" + letterFor(Number(number)).toLowerCase();
      item.textContent = letterFor(Number(number)) + number;
      container.appendChild(item);
    });
  }

  function renderPlayerCard(rows, boardNumber, canMark) {
    const grid = document.getElementById("playerCardGrid");
    const key = String(boardNumber) + ":" + JSON.stringify(rows);
    if (grid.dataset.cardKey !== key) {
      grid.dataset.cardKey = key;
      grid.replaceChildren();
      rows.forEach(row => row.forEach(value => {
        const cell = document.createElement("button");
        cell.type = "button";
        cell.className = "player-cell";
        if (Number(value) === 0) {
          cell.textContent = "★";
          cell.classList.add("free", "marked");
          cell.disabled = true;
        } else {
          cell.textContent = String(value);
          cell.dataset.number = String(value);
          const marked = markedNumbers.has(Number(value));
          cell.classList.toggle("marked", marked);
          cell.setAttribute("aria-pressed", marked ? "true" : "false");
          cell.disabled = !canMark;
        }
        grid.appendChild(cell);
      }));
    } else {
      grid.querySelectorAll(".player-cell[data-number]").forEach(cell => {
        cell.disabled = !canMark;
        const marked = markedNumbers.has(Number(cell.dataset.number));
        cell.classList.toggle("marked", marked);
        cell.setAttribute("aria-pressed", marked ? "true" : "false");
      });
    }
    document.getElementById("playerBoardNumber").textContent = boardNumber;
  }

  async function refreshRoom() {
    if (!currentRoomCode) return;
    try {
      const data = await apiRequest("/api/play-bingo/rooms/" + encodeURIComponent(currentRoomCode), {
        headers: authHeaders(false),
        cache: "no-store"
      });
      currentRoom = data.room;
      if (currentRoom.status === "waiting") {
        renderLobby(currentRoom);
        return;
      }
      renderGame(currentRoom);
      if (currentRoom.status === "completed") {
        if (callTimer) clearInterval(callTimer);
        callTimer = null;
      } else if (currentRoom.status === "in_progress" && currentRoom.isHost) {
        startCallLoop();
      }
    } catch (error) {
      document.getElementById("lobbyMessage").textContent = error.message;
      document.getElementById("gameRoomStatus").textContent = "RECONNECTING";
    }
  }

  function renderGame(room) {
    showScreen("game");
    document.getElementById("gameRoomCode").textContent = room.code;
    document.getElementById("gameRoomPlayers").textContent = room.playerCount;
    document.getElementById("gameRoomCalls").textContent = (room.drawnNumbers || []).length + " / 75";
    document.getElementById("gameRoomStatus").textContent = room.status === "completed" ? "FINISHED" : "LIVE";
    document.getElementById("gameCountdownLabel").textContent =
      room.status === "completed" ? "Finished" : room.isHost ? "Host is calling" : "Numbers are being called";
    const latest = Number(room.lastCalledNumber || 0);
    document.getElementById("latestCall").textContent = latest ? letterFor(latest) + "-" + latest : "—";
    renderCalledNumbers(room.drawnNumbers || []);
    renderRecentCalls(room.drawnNumbers || []);
    renderPlayerCard(room.ownCard, room.ownBoardNumber, room.status === "in_progress");

    const bingo = document.getElementById("bingoBtn");
    bingo.disabled = room.status !== "in_progress";
    bingo.textContent = room.status === "completed" ? "GAME FINISHED" : "BINGO!";
    const result = document.getElementById("gameResult");
    if (room.winner) {
      result.hidden = false;
      result.textContent = "🏆 WINNER: " + room.winner.displayName + " · BOARD #" + room.winner.boardNumber;
    } else if (room.status === "completed") {
      result.hidden = false;
      result.textContent = "All 75 numbers have been called. No winner.";
    } else {
      result.hidden = true;
      result.textContent = "";
    }
  }

  async function createRoom() {
    if (!selectedBoard) return;
    const button = document.getElementById("createRoomButton");
    button.disabled = true;
    roomActionMessage.textContent = "Creating your room...";
    try {
      const data = await apiRequest("/api/play-bingo/rooms", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ boardNumber: selectedBoard })
      });
      await enterRoom(data.room);
    } catch (error) {
      roomActionMessage.textContent = error.message;
      button.disabled = false;
    }
  }

  async function joinRoom() {
    if (!selectedBoard) return;
    const code = document.getElementById("roomCodeInput").value.trim().toUpperCase();
    if (!/^[A-F0-9]{8}$/.test(code)) {
      roomActionMessage.textContent = "Enter the 8-character room code.";
      return;
    }
    const button = document.getElementById("joinRoomButton");
    button.disabled = true;
    roomActionMessage.textContent = "Joining room...";
    try {
      const data = await apiRequest("/api/play-bingo/rooms/" + encodeURIComponent(code) + "/join", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({ boardNumber: selectedBoard })
      });
      await enterRoom(data.room);
    } catch (error) {
      roomActionMessage.textContent = error.message;
      button.disabled = false;
    }
  }

  async function enterRoom(room) {
    currentRoomCode = room.code;
    try { localStorage.setItem("playBingoRoomCode", room.code); } catch {}
    currentRoom = room;
    markedNumbers = new Set();
    startRoomPolling();
    if (room.status === "waiting") renderLobby(room);
    else renderGame(room);
    await refreshRoom();
  }

  async function startGame() {
    if (!currentRoomCode || !currentRoom || !currentRoom.isHost) return;
    const button = document.getElementById("startRoomButton");
    button.disabled = true;
    button.textContent = "STARTING...";
    try {
      const data = await apiRequest("/api/play-bingo/rooms/" + encodeURIComponent(currentRoomCode) + "/start", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({})
      });
      currentRoom = data.room;
      renderGame(currentRoom);
      startCallLoop();
      startRoomPolling();
    } catch (error) {
      document.getElementById("lobbyMessage").textContent = error.message;
      button.disabled = false;
      button.textContent = "START GAME";
    }
  }

  async function callNextNumber() {
    if (!currentRoomCode || callRequestRunning || !currentRoom || !currentRoom.isHost || currentRoom.status !== "in_progress") return;
    callRequestRunning = true;
    try {
      const data = await apiRequest("/api/play-bingo/rooms/" + encodeURIComponent(currentRoomCode) + "/call", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({})
      });
      currentRoom = data.room;
      renderGame(currentRoom);
      if (currentRoom.status === "completed" && callTimer) {
        clearInterval(callTimer);
        callTimer = null;
      }
    } catch (error) {
      if (error.message !== "Please wait for the next call.") {
        console.warn("Play Bingo number call:", error.message);
      }
    } finally {
      callRequestRunning = false;
    }
  }

  function startCallLoop() {
    if (callTimer || !currentRoom || !currentRoom.isHost) return;
    callNextNumber();
    callTimer = setInterval(callNextNumber, 5000);
  }

  async function claimBingo() {
    const button = document.getElementById("bingoBtn");
    if (!currentRoomCode || button.disabled) return;
    button.disabled = true;
    button.textContent = "VERIFYING...";
    try {
      const data = await apiRequest("/api/play-bingo/rooms/" + encodeURIComponent(currentRoomCode) + "/claim", {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({})
      });
      currentRoom = data.room;
      renderGame(currentRoom);
      if (callTimer) clearInterval(callTimer);
      callTimer = null;
    } catch (error) {
      window.alert(error.message);
      button.disabled = false;
      button.textContent = "BINGO!";
    }
  }

  function backToBoards() {
    stopRoomTimers();
    try { localStorage.removeItem("playBingoRoomCode"); } catch {}
    currentRoomCode = null;
    currentRoom = null;
    markedNumbers = new Set();
    showScreen("picker");
    document.getElementById("createRoomButton").disabled = false;
    document.getElementById("joinRoomButton").disabled = false;
    document.getElementById("startRoomButton").disabled = true;
    document.getElementById("startRoomButton").textContent = "START GAME";
    roomActions.hidden = true;
  }

  for (let number = 1; number <= 100; number += 1) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "board-choice";
    button.textContent = String(number);
    button.dataset.board = String(number);
    button.setAttribute("aria-label", "Select board " + number);
    button.setAttribute("aria-pressed", "false");
    button.addEventListener("click", () => chooseBoard(number));
    choices.appendChild(button);
  }

  document.getElementById("joinButton").addEventListener("click", () => {
    if (!selectedBoard) return;
    roomActions.hidden = false;
    roomActionMessage.textContent = "Create a room or enter a friend's room code.";
  });
  document.getElementById("createRoomButton").addEventListener("click", createRoom);
  document.getElementById("joinRoomButton").addEventListener("click", joinRoom);
  document.getElementById("roomCodeInput").addEventListener("input", event => {
    event.target.value = event.target.value.toUpperCase().replace(/[^A-F0-9]/g, "").slice(0, 8);
  });
  document.getElementById("copyRoomCodeButton").addEventListener("click", async () => {
    if (!currentRoomCode) return;
    try {
      await navigator.clipboard.writeText(currentRoomCode);
      document.getElementById("copyRoomCodeButton").textContent = "COPIED ✓";
    } catch {
      document.getElementById("lobbyMessage").textContent = "Room code: " + currentRoomCode;
    }
  });
  document.getElementById("startRoomButton").addEventListener("click", startGame);
  document.getElementById("backToBoardsButton").addEventListener("click", backToBoards);
  document.getElementById("refreshGameBtn").addEventListener("click", refreshRoom);
  document.getElementById("leaveGameBtn").addEventListener("click", backToBoards);
  document.getElementById("bingoBtn").addEventListener("click", claimBingo);


  (async function resumeSavedRoom() {
    if (!telegram || !telegram.initData) return;
    let savedCode = "";
    try { savedCode = localStorage.getItem("playBingoRoomCode") || ""; } catch {}
    if (!/^[A-F0-9]{8}$/.test(savedCode)) return;
    currentRoomCode = savedCode;
    await refreshRoom();
    if (currentRoomCode && !pollTimer) startRoomPolling();
  })();

  document.getElementById("playerCardGrid").addEventListener("click", event => {
    const cell = event.target.closest(".player-cell[data-number]");
    if (!cell || cell.disabled) return;
    const number = Number(cell.dataset.number);
    if (markedNumbers.has(number)) markedNumbers.delete(number);
    else markedNumbers.add(number);
    const marked = markedNumbers.has(number);
    cell.classList.toggle("marked", marked);
    cell.setAttribute("aria-pressed", marked ? "true" : "false");
  });
})();
