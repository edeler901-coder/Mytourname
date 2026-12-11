(() => {
  const telegram = window.Telegram && window.Telegram.WebApp;
  const choices = document.getElementById("boardChoices");
  const preview = document.getElementById("boardPreview");
  const confirmButton = document.getElementById("confirmBoardButton");
  const refreshButton = document.getElementById("refreshBoardButton");
  const boardPicker = document.getElementById("boardPicker");
  const gameRoom = document.getElementById("gameRoom");
  const calledNumbersBoard = document.getElementById("calledNumbersBoard");
  const playerCardGrid = document.getElementById("playerCardGrid");
  const playerBoardNumber = document.getElementById("playerBoardNumber");
  const walletDisplay = document.getElementById("playWalletBalance");
  const bonusDisplay = document.getElementById("playBonusBalance");
  const CACHE_KEY = "bingo-champions-permanent-cartelas-v1";
  let previewedBoard = null;
  let boards = null;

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

  function isValidCatalog(value) {
    if (!value || typeof value !== "object") return false;
    for (let number = 1; number <= 100; number += 1) {
      const board = value[String(number)];
      if (!board || Number(board.boardNumber) !== number ||
          !Array.isArray(board.rows) || board.rows.length !== 5 ||
          board.rows.some(row => !Array.isArray(row) || row.length !== 5)) {
        return false;
      }
    }
    return true;
  }

  async function loadCatalog() {
    try {
      const saved = localStorage.getItem(CACHE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (isValidCatalog(parsed)) {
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

    if (!response.ok || !data.success || !isValidCatalog(data.boards)) {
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
        cell.disabled = true;
        cell.className = "player-cell" + (free ? " free" : "");
        cell.textContent = free ? "★" : String(value);
        cardFragment.appendChild(cell);
      });
    });
    playerCardGrid.replaceChildren(cardFragment);
    playerBoardNumber.textContent = String(previewedBoard);
    boardPicker.hidden = true;
    gameRoom.hidden = false;
    window.scrollTo(0, 0);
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
