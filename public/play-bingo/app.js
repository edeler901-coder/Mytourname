(() => {
  const telegram = window.Telegram && window.Telegram.WebApp;
  const choices = document.getElementById("boardChoices");
  const preview = document.getElementById("boardPreview");
  const confirmButton = document.getElementById("confirmBoardButton");
  const refreshButton = document.getElementById("refreshBoardButton");
  const boardPicker = document.getElementById("boardPicker");
  const gameRoom = document.getElementById("gameRoom");
  const gameRoomMain = document.getElementById("gameRoomMain");
  const calledNumbersBoard = document.getElementById("calledNumbersBoard");
  const playerCardGrid = document.getElementById("playerCardGrid");
  const playerBoardNumber = document.getElementById("playerBoardNumber");
  const playerCardsContainer = document.getElementById("playerCardsContainer");
  const addBoardButton = document.getElementById("addBoardButton");
  const additionalBoardPicker = document.getElementById("additionalBoardPicker");
  const additionalBoardChoices = document.getElementById("additionalBoardChoices");
  const additionalBoardPreview = document.getElementById("additionalBoardPreview");
  const confirmAdditionalBoardButton = document.getElementById("confirmAdditionalBoardButton");
  const cancelAdditionalBoardButton = document.getElementById("cancelAdditionalBoardButton");
  const walletDisplay = document.getElementById("playWalletBalance");
  const bonusDisplay = document.getElementById("playBonusBalance");
  const CACHE_KEY = "bingo-champions-play-bingo-cartelas-1-100-v3";
  const ADDITIONAL_CACHE_KEY = "bingo-champions-play-bingo-cartelas-101-200-v1";
  let previewedBoard = null;
  const additionalSelectedBoards = new Set();
  const selectedBoards = new Set();
  const liveGameScreen = document.getElementById("liveGameScreen");
  function updateCartelaScrollMode() {
    const multiple = selectedBoards.size > 1;
    playerCardsContainer.classList.toggle("has-multiple-cartelas", multiple);
    liveGameScreen.classList.toggle("has-multiple-cartelas", multiple);
    if (playerBoardNumber.parentElement) {
      playerBoardNumber.parentElement.hidden = multiple;
    }
  }
  function createCartelaBingoButton(number) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cartela-bingo-button";
    button.textContent = "BINGO! (" + number + ")";
    button.setAttribute("aria-label", "Bingo for cartela " + number);
    return button;
  }
  let boards = null;
  let additionalBoards = null;
  let joinedMatchId = null;
  let stateTimer = null;
  let startRequestedMatchId = null;
  const markedNumbers = {};

  if (telegram) {
    telegram.ready();
    telegram.expand();
  }

  async function loadBalances() {
    if (!telegram || !telegram.initData) {
      walletDisplay.textContent = "—";
      bonusDisplay.textContent = "—";
      return;
    }

    try {
      const response = await fetch("/api/player/balance", {
        headers: { "X-Telegram-Init-Data": telegram.initData },
        cache: "no-store"
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Unable to load balances.");

      const format = value => Number(value || 0).toLocaleString("en-US") + " Br";
      walletDisplay.textContent = format(result.balance);
      bonusDisplay.textContent = format(result.bonusBalance);
    } catch (error) {
      console.error("Play Bingo balance lookup failed:", error);
      walletDisplay.textContent = "—";
      bonusDisplay.textContent = "—";
    }
  }

  function renderPreview(board, number) {
    if (!board || !Array.isArray(board.rows) || board.rows.length !== 5) {
      throw new Error("The board preview has an invalid format.");
    }

    const fragment = document.createDocumentFragment();
    board.rows.forEach((row, rowIndex) => {
      if (!Array.isArray(row) || row.length !== 5) {
        throw new Error("The board preview has an invalid format.");
      }
      row.forEach((value, columnIndex) => {
        const cell = document.createElement("span");
        const free = rowIndex === 2 && columnIndex === 2;
        cell.className = "board-preview-cell" + (free ? " free" : "");
        cell.textContent = free ? "★" : String(value);
        fragment.appendChild(cell);
      });
    });

    preview.replaceChildren(fragment);
  }

  function chooseBoard(number) {
    if (!boards) {
      return;
    }

    previewedBoard = number;

    choices.querySelectorAll("button").forEach(item => {
      const active = Number(item.dataset.board) === number;
      item.classList.toggle("selected", active);
      item.setAttribute("aria-pressed", active ? "true" : "false");
    });
    confirmButton.disabled = false;
    confirmButton.textContent = "Select";

    try {
      const board = boards[String(number)];
      if (!board) throw new Error("Board " + number + " is unavailable.");
      if (previewedBoard !== number) return;
      renderPreview(board, number);
    } catch (error) {
      preview.replaceChildren(Object.assign(document.createElement("p"), {
        className: "selection-preview-empty",
        textContent: "Board preview unavailable."
      }));
    }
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

  function isValidCatalog(value, start, end) {
    if (!value || typeof value !== "object") return false;
    for (let number = start; number <= end; number += 1) {
      const board = value[String(number)];
      if (!board || Number(board.boardNumber) !== number ||
          !Array.isArray(board.rows) || board.rows.length !== 5 ||
          board.rows.some(row => !Array.isArray(row) || row.length !== 5)) {
        return false;
      }
    }
    return true;
  }

  function renderAdditionalBoardChoices() {
    for (let number = 101; number <= 200; number += 1) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "additional-board-choice";
      button.textContent = String(number);
      button.dataset.board = String(number);
      button.addEventListener("click", () => {
        if (!additionalBoards || selectedBoards.has(number)) return;
        if (additionalSelectedBoards.has(number)) {
          additionalSelectedBoards.delete(number);
        } else {
          additionalSelectedBoards.add(number);
        }
        additionalBoardChoices.querySelectorAll("button").forEach(item => {
          const itemNumber = Number(item.dataset.board);
          item.classList.toggle("selected", additionalSelectedBoards.has(itemNumber));
          item.setAttribute("aria-pressed", additionalSelectedBoards.has(itemNumber) ? "true" : "false");
        });
        const board = additionalBoards[String(number)];
        additionalBoardPreview.replaceChildren();
        board.rows.forEach((row, rowIndex) => row.forEach((value, columnIndex) => {
          const cell = document.createElement("span");
          cell.className = "additional-preview-cell" + (rowIndex === 2 && columnIndex === 2 ? " free" : "");
          cell.textContent = rowIndex === 2 && columnIndex === 2 ? "★" : String(value);
          additionalBoardPreview.appendChild(cell);
        }));
        confirmAdditionalBoardButton.disabled = additionalSelectedBoards.size === 0;
        confirmAdditionalBoardButton.textContent = additionalSelectedBoards.size
          ? "Add " + additionalSelectedBoards.size + " Cartela" + (additionalSelectedBoards.size === 1 ? "" : "s")
          : "Add Selected Cartelas";
      });
      additionalBoardChoices.appendChild(button);
    }
  }

  async function loadCatalog() {
    try {
      const saved = localStorage.getItem(CACHE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (isValidCatalog(parsed, 1, 100)) {
          boards = parsed;
          return;
        }
        localStorage.removeItem(CACHE_KEY);
      }
    } catch (error) {
      // Continue by loading the permanent catalog from the server.
    }

    const response = await fetch("/api/player/boards", { method: "GET" });
    const data = await response.json();

    if (!response.ok || !data.success || !isValidCatalog(data.boards, 1, 100)) {
      throw new Error(data.error || "Could not load the permanent cartelas.");
    }

    boards = data.boards;
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(boards));
    } catch (error) {
      // The in-memory catalog remains usable if device storage is unavailable.
    }

    if (previewedBoard) chooseBoard(previewedBoard);
  }

  async function loadAdditionalCatalog() {
    if (additionalBoards) return;
    try {
      const saved = localStorage.getItem(ADDITIONAL_CACHE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (isValidCatalog(parsed, 101, 200)) {
          additionalBoards = parsed;
          renderAdditionalBoardChoices();
          return;
        }
        localStorage.removeItem(ADDITIONAL_CACHE_KEY);
      }
    } catch (error) {
      // Continue with the server catalog.
    }

    const response = await fetch("/api/player/boards/additional", { method: "GET" });
    const data = await response.json();
    if (!response.ok || !data.success || !isValidCatalog(data.boards, 101, 200)) {
      throw new Error(data.error || "Could not load cartelas 101–200.");
    }
    additionalBoards = data.boards;
    try {
      localStorage.setItem(ADDITIONAL_CACHE_KEY, JSON.stringify(additionalBoards));
    } catch (error) {
      // The in-memory catalog remains usable.
    }
    renderAdditionalBoardChoices();
  }

  async function api(path, method = "GET", body) {
    if (!telegram || !telegram.initData) throw new Error("Open Play Bingo inside Telegram.");
    const response = await fetch(path, {
      method,
      headers: { "X-Telegram-Init-Data": telegram.initData, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store"
    });
    const data = await response.json();
    if (!response.ok || data.success === false) throw new Error(data.error || "Play Bingo request failed.");
    return data;
  }

  function getMarkedNumbers() {
    const marked = {};
    playerCardsContainer.querySelectorAll(".player-card-area").forEach(area => {
      const number = area.dataset.boardNumber;
      area.querySelectorAll(".player-cell.marked").forEach(cell => {
        const cells = Array.from(area.querySelectorAll(".player-cell"));
        const index = cells.indexOf(cell);
        const row = Math.floor(index / 5), column = index % 5;
        marked[number + ":" + row + ":" + column] = true;
      });
    });
    return marked;
  }

  function buildPlayerCard(area, board, number) {
    area.dataset.boardNumber = String(number);
    const grid = area.querySelector(".player-card-grid") || area.querySelector("#playerCardGrid");
    const fragment = document.createDocumentFragment();
    board.rows.forEach((row, rowIndex) => row.forEach((value, columnIndex) => {
      const free = rowIndex === 2 && columnIndex === 2;
      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "player-cell" + (free ? " free" : "");
      cell.textContent = free ? "★" : String(value);
      if (!free) cell.addEventListener("click", () => cell.classList.toggle("marked"));
      fragment.appendChild(cell);
    }));
    grid.replaceChildren(fragment);
    const oldBingoButton = area.querySelector(".cartela-bingo-button");
    if (oldBingoButton) oldBingoButton.remove();
    const bingoButton = createCartelaBingoButton(number);
    bingoButton.addEventListener("click", async () => {
      try {
        bingoButton.disabled = true;
        const result = await api("/api/play-bingo/claim", "POST", { markedNumbers: getMarkedNumbers() });
        alert("BINGO! You won " + Number(result.prize || 0) + " Br.");
      } catch (error) {
        alert(error.message);
      } finally {
        bingoButton.disabled = false;
      }
    });
    area.appendChild(bingoButton);
  }

  function renderMatch(match) {
    if (!match) return;
    const info = gameRoom.querySelector(".game-info-bar");
    const fields = info.querySelectorAll("div strong");
    if (fields[0]) fields[0].textContent = match.matchId || "—";
    if (fields[1]) fields[1].textContent = String(Object.keys(match.players || {}).length);
    if (fields[2]) {
      const remaining = match.status === "countdown" ? Math.max(0, Math.ceil((Number(match.countdownEndsAt) - Date.now()) / 1000)) : 0;
      fields[2].textContent = match.status === "countdown" ? remaining + "s" : match.status === "inprogress" ? "LIVE" : match.status.toUpperCase();
      if (match.status === "countdown" && remaining === 0 && startRequestedMatchId !== match.matchId) {
        startRequestedMatchId = match.matchId;
        api("/api/play-bingo/start", "POST", { matchId: match.matchId })
          .then(() => refreshMatchState())
          .catch(error => {
            startRequestedMatchId = null;
            console.error("Play Bingo start trigger failed:", error);
          });
      }
      if (match.status === "inprogress" || match.status === "waiting") {
        if (startRequestedMatchId === match.matchId) startRequestedMatchId = null;
      }
    }
    if (fields[3]) fields[3].textContent = String(match.currentCall || "—");
    const called = new Set(match.calledNumbers || []);
    calledNumbersBoard.querySelectorAll(".called-number").forEach(cell => {
      const number = Number(cell.textContent);
      cell.classList.toggle("called", called.has(number));
    });
    const currentCall = gameRoom.querySelector(".current-call-panel strong");
    if (currentCall) currentCall.textContent = match.currentCall || "—";
    const recent = gameRoom.querySelector(".recent-calls");
    if (recent) recent.textContent = (match.calledNumbers || []).slice(-5).reverse().join("  •  ");
    const bingo = document.getElementById("bingoBtn");
    if (bingo) {
      bingo.disabled = match.status !== "inprogress";
      bingo.onclick = async () => {
        try {
          bingo.disabled = true;
          const result = await api("/api/play-bingo/claim", "POST", { markedNumbers: getMarkedNumbers() });
          alert("BINGO! You won " + Number(result.prize || 0) + " Br.");
        } catch (error) { alert(error.message); bingo.disabled = false; }
      };
    }
    if (match.status === "completed") {
      const winner = match.winner ? match.winner.displayName : "No winner";
      const status = document.getElementById("bingoBtn");
      if (status) status.textContent = winner + " won " + Number(match.winningPrize || 0) + " Br";
      loadBalances();
      if (stateTimer) clearInterval(stateTimer);
    }
  }

  async function refreshMatchState() {
    try {
      const data = await api("/api/play-bingo/state");
      if (!data.joined || !data.match) return;
      joinedMatchId = data.match.matchId || joinedMatchId;
      renderMatch(data.match);
    } catch (error) { console.error("Play Bingo state refresh failed:", error); }
  }

  // Game-state updates run independently from room navigation and registration.
  function startGameStateListener() {
    if (stateTimer) clearInterval(stateTimer);
    refreshMatchState();
    stateTimer = setInterval(refreshMatchState, 1000);
  }

  // Register the selected cartela in the background. A transient lobby
  // transition can be retried without preventing the player entering the room.
  async function registerSelectedBoard(boardNumber) {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        const result = await api("/api/play-bingo/join", "POST", {
          boardNumbers: [boardNumber]
        });
        if (!result.match || !result.match.matchId) {
          throw new Error("The server did not confirm your cartela reservation.");
        }
        joinedMatchId = result.match.matchId;
        loadBalances();
        return result.match;
      } catch (error) {
        const message = String(error.message || "").toLowerCase();
        if (!message.includes("previous match is transitioning") || attempt === 9) {
          throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    }
    throw new Error("The server could not confirm your cartela reservation.");
  }

  confirmButton.addEventListener("click", async () => {
    if (!previewedBoard || !boards || !boards[String(previewedBoard)] || confirmButton.disabled) return;

    const boardNumber = Number(previewedBoard);
    const board = boards[String(boardNumber)];
    confirmButton.disabled = true;
    confirmButton.textContent = "Joining...";

    try {
      // Do not show the game room until the server confirms the exact match
      // and the participant/cartela reservation in that match record.
      const match = await registerSelectedBoard(boardNumber);
      selectedBoards.add(boardNumber);

      const firstCardArea = playerCardGrid.closest(".player-card-area");
      buildPlayerCard(firstCardArea, board, boardNumber);
      playerBoardNumber.textContent = String(boardNumber);
      updateCartelaScrollMode();

      const calledFragment = document.createDocumentFragment();
      for (let number = 1; number <= 75; number += 1) {
        const cell = document.createElement("span");
        cell.className = "called-number";
        cell.textContent = String(number);
        calledFragment.appendChild(cell);
      }
      calledNumbersBoard.replaceChildren(calledFragment);

      boardPicker.hidden = true;
      gameRoom.hidden = false;
      window.scrollTo(0, 0);
      renderMatch(match);
      startGameStateListener();
    } catch (error) {
      console.error("Play Bingo confirmed join failed:", error);
      alert(error.message || "The server could not confirm your cartela reservation.");
      confirmButton.disabled = false;
      confirmButton.textContent = "Select";
    }
  });

  addBoardButton.addEventListener("click", () => {
    gameRoomMain.hidden = true;
    additionalBoardPicker.hidden = false;
    additionalBoardPicker.scrollIntoView({ behavior: "smooth", block: "start" });
    loadAdditionalCatalog().catch(error => {
      additionalBoardPreview.textContent = error.message;
    });
  });

  function appendAdditionalCartela(number, board) {
    const area = document.createElement("section");
    area.className = "player-card-area";
    area.dataset.boardNumber = String(number);
    const letters = document.createElement("div");
    letters.className = "bingo-letters player-letters";
    ["B", "I", "N", "G", "O"].forEach(letter => {
      const span = document.createElement("span");
      span.textContent = letter;
      letters.appendChild(span);
    });
    const grid = document.createElement("div");
    grid.className = "player-card-grid";
    board.rows.forEach((row, rowIndex) => row.forEach((value, columnIndex) => {
      const cell = document.createElement("button");
      const free = rowIndex === 2 && columnIndex === 2;
      cell.type = "button";
      cell.className = "player-cell" + (free ? " free" : "");
      cell.textContent = free ? "★" : String(value);
      if (!free) cell.addEventListener("click", () => cell.classList.toggle("marked"));
      grid.appendChild(cell);
    }));
    area.append(letters, grid, createCartelaBingoButton(number));
    playerCardsContainer.appendChild(area);
    selectedBoards.add(number);
    updateCartelaScrollMode();
    const chosenButton = additionalBoardChoices.querySelector('[data-board="' + number + '"]');
    if (chosenButton) {
      chosenButton.disabled = true;
      chosenButton.classList.add("already-added");
      chosenButton.classList.remove("selected");
      chosenButton.setAttribute("aria-pressed", "false");
    }
  }

  function resetAdditionalBoardSelection() {
    additionalSelectedBoards.clear();
    confirmAdditionalBoardButton.disabled = true;
    confirmAdditionalBoardButton.textContent = "Add Selected Cartelas";
    additionalBoardChoices.querySelectorAll("button").forEach(item => {
      item.classList.remove("selected");
      item.setAttribute("aria-pressed", "false");
    });
    additionalBoardPreview.textContent = "Select cartelas to preview them";
  }

  cancelAdditionalBoardButton.addEventListener("click", () => {
    additionalBoardPicker.hidden = true;
    gameRoomMain.hidden = false;
    resetAdditionalBoardSelection();
  });

  confirmAdditionalBoardButton.addEventListener("click", async () => {
    const numbers = Array.from(additionalSelectedBoards)
      .filter(number => !selectedBoards.has(number))
      .sort((a, b) => a - b);
    if (!numbers.length || !additionalBoards) return;
    confirmAdditionalBoardButton.disabled = true;
    try {
      await api("/api/play-bingo/add-cartelas", "POST", { boardNumbers: numbers });
      numbers.forEach(number => {
        const board = additionalBoards[String(number)];
        if (board) {
          appendAdditionalCartela(number, board);
          const area = playerCardsContainer.querySelector('[data-board-number="' + number + '"]');
          if (area) buildPlayerCard(area, board, number);
        }
      });
      additionalBoardPicker.hidden = true;
      gameRoomMain.hidden = false;
      resetAdditionalBoardSelection();
      await loadBalances();
      await refreshMatchState();
    } catch (error) {
      alert(error.message);
      confirmAdditionalBoardButton.disabled = additionalSelectedBoards.size === 0;
    }
  });

  refreshButton.addEventListener("click", () => window.location.reload());
  const leaveGameButton = document.getElementById("leaveGameBtn");
  if (leaveGameButton) leaveGameButton.addEventListener("click", async () => {
    if (!confirm("Leave this game? You will not be able to continue this match.")) return;
    leaveGameButton.disabled = true;
    try {
      await api("/api/play-bingo/leave", "POST", {});
      if (stateTimer) clearInterval(stateTimer);
      stateTimer = null;
      joinedMatchId = null;
      selectedBoards.clear();
      additionalSelectedBoards.clear();
      playerCardsContainer.replaceChildren();
      playerCardGrid.replaceChildren();
      gameRoom.hidden = true;
      gameRoomMain.hidden = false;
      boardPicker.hidden = false;
      additionalBoardPicker.hidden = true;
      window.scrollTo(0, 0);
      loadBalances();
      alert("You have left the game.");
    } catch (error) {
      alert(error.message);
    } finally {
      leaveGameButton.disabled = false;
    }
  });

  const refreshGameButton = document.getElementById("refreshGameBtn");
  if (refreshGameButton) refreshGameButton.addEventListener("click", refreshMatchState);

  loadBalances();

  loadCatalog().catch(error => {
    preview.replaceChildren(Object.assign(document.createElement("p"), {
      className: "selection-preview-empty",
      textContent: error.message
    }));
    confirmButton.disabled = true;
  });

  if (!telegram || !telegram.initData) {
  }
})();
