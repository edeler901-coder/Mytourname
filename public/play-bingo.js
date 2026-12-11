(() => {
  const telegram = window.Telegram && window.Telegram.WebApp;
  const apiUrl = window.location.origin;
  const choices = document.getElementById("boardChoices");
  const preview = document.getElementById("boardPreview");
  const selectedLabel = document.getElementById("selectedBoardNumber");
  const previewLabel = document.getElementById("previewBoardLabel");
  const message = document.getElementById("selectionMessage");
  const cache = new Map();
  let selectedBoard = null;
  let currentRoomCode = "SHARED";
  let currentRoom = null;
  let pollTimer = null;
  let requestId = 0;
  let markedNumbers = new Set();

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
        if (currentRoom) document.getElementById("joinButton").textContent = "SAVE CARTELA";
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
    pollTimer = null;
  }

  function startRoomPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(refreshRoom, 1000);
  }

  function renderLobby(room) {
    showScreen("lobby");
    document.getElementById("lobbyRoomCode").textContent="OPEN";
    document.getElementById("lobbyPlayerCount").textContent=room.playerCount+(room.playerCount===1?" PLAYER":" PLAYERS");
    const list=document.getElementById("lobbyPlayers");
    list.replaceChildren();
    (room.players||[]).forEach(player=>{
      const row=document.createElement("div"); row.className="room-player-row";
      const name=document.createElement("strong"); name.textContent=player.displayName||"Player";
      const detail=document.createElement("span"); detail.textContent="BOARD #"+player.boardNumber;
      row.append(name,detail); list.appendChild(row);
    });
    const message=document.getElementById("lobbyMessage");
    if(room.status==="countdown") {
      const seconds=Math.max(0,Math.ceil((Number(room.countdownEndsAt)-Date.now())/1000));
      message.textContent="GAME STARTS IN "+seconds+" SECONDS";
    } else {
      message.textContent="WAITING";
    }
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
      if (currentRoom.status === "waiting" && !currentRoom.ownCard) {
        stopRoomTimers();
        currentRoomCode = null;
        currentRoom = null;
        markedNumbers = new Set();
        try { localStorage.removeItem("playBingoRoomCode"); } catch {}
        showScreen("picker");
        document.getElementById("joinButton").disabled = false;
        document.getElementById("joinButton").textContent = "JOIN GAME";
        message.textContent = "The previous game has ended. Choose a cartela for the next game.";
        return;
      }
      renderGame(currentRoom);
      if (currentRoom.status === "completed" &&
          Date.now() > Number(currentRoom.resultDisplayUntil || 0) + 500) {
        // Keep polling once more so the server can reset the shared room.
      }

    } catch (error) {
      document.getElementById("lobbyMessage").textContent = error.message;
      document.getElementById("gameRoomStatus").textContent = "RECONNECTING";
    }
  }

  function renderGame(room) {
    showScreen("game");
    document.getElementById("gameRoomCode").textContent = "SHARED";
    document.getElementById("gameRoomPlayers").textContent = room.playerCount;
    document.getElementById("gameRoomCalls").textContent = (room.drawnNumbers || []).length + " / 75";
    document.getElementById("gameRoomStatus").textContent =
      room.status === "completed" ? "FINISHED" :
      room.status === "waiting" ? "WAITING" :
      room.status === "countdown" ? "COUNTDOWN" : "LIVE";
    const countdownSeconds = Math.max(0, Math.ceil((Number(room.countdownEndsAt || 0) - Date.now()) / 1000));
    document.getElementById("gameCountdownLabel").textContent =
      room.status === "waiting" ? "WAITING" :
      room.status === "countdown" ? "GAME STARTS IN " + countdownSeconds + " SECONDS" :
      room.status === "completed" ? "Finished" : "Numbers called every 5 seconds";
    const latest = Number(room.lastCalledNumber || 0);
    document.getElementById("latestCall").textContent = latest ? letterFor(latest) + "-" + latest : "—";
    renderCalledNumbers(room.drawnNumbers || []);
    renderRecentCalls(room.drawnNumbers || []);
    renderPlayerCard(room.ownCard, room.ownBoardNumber, room.status === "in_progress");

    const changeCartela = document.getElementById("changeCartelaBtn");
    changeCartela.hidden = !(room.status === "waiting" ||
      (room.status === "countdown" && Date.now() < Number(room.countdownEndsAt || 0)));
    const bingo = document.getElementById("bingoBtn");
    const claimWindowOpen = room.status === "completed" &&
      Date.now() <= Number(room.claimWindowEndsAt || 0);
    bingo.disabled = room.status !== "in_progress" && !claimWindowOpen;
    bingo.textContent = room.status === "completed" && !claimWindowOpen ? "GAME FINISHED" : "BINGO!";
    const result = document.getElementById("gameResult");
    const winners = Array.isArray(room.winners) ? room.winners : (room.winner ? [room.winner] : []);
    const winnerPopup = document.getElementById("winnerPopup");
    const winnerPopupContent = document.getElementById("winnerPopupContent");
    if (winners.length) {
      winnerPopupContent.replaceChildren();
      winners.forEach(winner => {
        const line = document.createElement("p");
        line.className = "winner-popup-player";
        line.textContent = winner.displayName + " · BOARD #" + winner.boardNumber;
        winnerPopupContent.appendChild(line);
      });
      winnerPopup.hidden = false;
      result.hidden = true;
    } else if (room.status === "completed") {
      document.getElementById("winnerPopupTitle").textContent = "NO WINNER";
      winnerPopupContent.replaceChildren(Object.assign(document.createElement("p"), {
        className: "winner-popup-player",
        textContent: "All 75 numbers have been called."
      }));
      winnerPopup.hidden = false;
      result.hidden = true;
    } else {
      document.getElementById("winnerPopupTitle").textContent = "BINGO WINNER!";
      winnerPopup.hidden = true;
      result.hidden = true;
      result.textContent = "";
    }
  }

  async function joinSharedRoom() {
    if(!selectedBoard) return;
    const button=document.getElementById("joinButton");
    button.disabled=true;
    message.textContent=currentRoom ? "Saving your new cartela..." : "Joining the shared room...";
    try {
      const data=await apiRequest("/api/play-bingo/rooms/SHARED/join",{
        method:"POST",headers:authHeaders(true),body:JSON.stringify({boardNumber:selectedBoard})
      });
      await enterRoom(data.room);
    } catch(error) {
      message.textContent=error.message;
      button.disabled=false;
    }
  }

  async function enterRoom(room) {
    currentRoomCode = "SHARED";
    try { localStorage.setItem("playBingoRoomCode", "SHARED"); } catch {}
    currentRoom = room;
    document.getElementById("joinButton").textContent = "CONTINUE";
    markedNumbers = new Set();
    startRoomPolling();
    renderGame(room);
    await refreshRoom();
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
      // Continue polling through the simultaneous-claim window so every
      // claimant receives the complete winners list.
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
    document.getElementById("joinButton").disabled = false;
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

  document.getElementById("joinButton").addEventListener("click", joinSharedRoom);
  document.getElementById("changeCartelaBtn").addEventListener("click", () => {
    if (!currentRoom || (currentRoom.status !== "waiting" && currentRoom.status !== "countdown")) return;
    selectedBoard = currentRoom.ownBoardNumber;
    selectedLabel.textContent = selectedBoard ? "#" + selectedBoard : "—";
    document.getElementById("joinButton").textContent = "SAVE CARTELA";
    document.getElementById("joinButton").disabled = true;
    message.textContent = "Choose an available cartela. You can change it until the countdown ends.";
    if (selectedBoard && cache.has(selectedBoard)) renderPreview(cache.get(selectedBoard), selectedBoard);
    choices.querySelectorAll("button").forEach(item => {
      const active = Number(item.dataset.board) === selectedBoard;
      item.classList.toggle("selected", active);
      item.setAttribute("aria-pressed", active ? "true" : "false");
    });
    showScreen("picker");
  });
  document.getElementById("backToBoardsButton").addEventListener("click", backToBoards);
  document.getElementById("refreshGameBtn").addEventListener("click", refreshRoom);
  document.getElementById("leaveGameBtn").addEventListener("click", backToBoards);
  document.getElementById("bingoBtn").addEventListener("click", claimBingo);


  (async function resumeSavedRoom() {
    if (!telegram || !telegram.initData) return;
    let savedCode = "";
    try { savedCode = localStorage.getItem("playBingoRoomCode") || ""; } catch {}
    if (savedCode !== "SHARED") return;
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
