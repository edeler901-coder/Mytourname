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
  let requestId = 0;

  if (telegram) {
    telegram.ready();
    telegram.expand();
  }

  function authHeaders() {
    const headers = {};
    if (telegram && telegram.initData) headers["X-Telegram-Init-Data"] = telegram.initData;
    return headers;
  }

  async function loadBoard(number) {
    const response = await fetch(apiUrl + "/api/player/board/" + number, {
      headers: authHeaders(),
      cache: "no-store"
    });
    const data = await response.json();
    if (!response.ok || !data.success || !data.board) {
      throw new Error(data.error || "Could not load this board.");
    }
    return data.board;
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
    const currentRequest = ++requestId;
    selectedLabel.textContent = "#" + number;
    message.textContent = "Loading board #" + number + " preview…";
    choices.querySelectorAll("button").forEach(item => {
      const active = Number(item.dataset.board) === number;
      item.classList.toggle("selected", active);
      item.setAttribute("aria-pressed", active ? "true" : "false");
    });
    try {
      const board = cache.has(number) ? cache.get(number) : await loadBoard(number);
      cache.set(number, board);
      if (currentRequest !== requestId || selectedBoard !== number) return;
      renderPreview(board, number);
      message.textContent = "Board #" + number + " selected.";
    } catch (error) {
      if (currentRequest !== requestId) return;
      message.textContent = error.message;
      preview.replaceChildren(Object.assign(document.createElement("p"), {
        className: "selection-preview-empty",
        textContent: "Board preview unavailable."
      }));
      previewLabel.textContent = "BOARD #" + number;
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

  if (!telegram || !telegram.initData) {
    message.textContent = "Open Play Bingo from the Bingo Champions Telegram bot.";
  }
})();
