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

  confirmButton.addEventListener("click", () => {
    if (!previewedBoard || !boards || !boards[String(previewedBoard)]) return;

    const board = boards[String(previewedBoard)];
    const calledFragment = document.createDocumentFragment();
    for (let number = 1; number <= 75; number += 1) {
      const cell = document.createElement("span");
      cell.className = "called-number";
      cell.textContent = String(number);
      calledFragment.appendChild(cell);
    }
    calledNumbersBoard.replaceChildren(calledFragment);

    const cardFragment = document.createDocumentFragment();
    board.rows.forEach((row, rowIndex) => {
      row.forEach((value, columnIndex) => {
        const cell = document.createElement("button");
        const free = rowIndex === 2 && columnIndex === 2;
        cell.type = "button";
        cell.className = "player-cell" + (free ? " free" : "");
        cell.textContent = free ? "★" : String(value);
        if (!free) cell.addEventListener("click", () => cell.classList.toggle("marked"));
        cardFragment.appendChild(cell);
      });
    });
    playerCardGrid.replaceChildren(cardFragment);
    const firstCardArea = playerCardGrid.closest(".player-card-area");
    firstCardArea.appendChild(createCartelaBingoButton(previewedBoard));
    playerBoardNumber.textContent = String(previewedBoard);
    playerCardGrid.closest(".player-card-area").dataset.boardNumber = String(previewedBoard);
    selectedBoards.add(Number(previewedBoard));
    updateCartelaScrollMode();
    boardPicker.hidden = true;
    gameRoom.hidden = false;
    window.scrollTo(0, 0);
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
    const caption = document.createElement("p");
    caption.className = "player-board-caption";
    caption.textContent = "Board number ";
    const strong = document.createElement("strong");
    strong.textContent = String(number);
    caption.appendChild(strong);
    area.append(letters, grid, caption, createCartelaBingoButton(number));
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

  confirmAdditionalBoardButton.addEventListener("click", () => {
    const numbers = Array.from(additionalSelectedBoards)
      .filter(number => !selectedBoards.has(number))
      .sort((a, b) => a - b);
    if (!numbers.length || !additionalBoards) return;

    numbers.forEach(number => {
      const board = additionalBoards[String(number)];
      if (board) appendAdditionalCartela(number, board);
    });

    additionalBoardPicker.hidden = true;
    gameRoomMain.hidden = false;
    resetAdditionalBoardSelection();
  });

  refreshButton.addEventListener("click", () => window.location.reload());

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
