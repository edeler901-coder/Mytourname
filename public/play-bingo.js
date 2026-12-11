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

  async function chooseBoard(number, button) {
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
      message.textContent = "Board #" + number + " selected for preview.";
      return;
    }

    const currentRequest = ++requestId;
    try {
      if (!telegram || !telegram.initData) {
        throw new Error("Open this page from the Bingo Champions Telegram bot to load board previews.");
      }
      const response = await fetch(apiUrl + "/api/player/board/" + number, {
        headers: { "X-Telegram-Init-Data": telegram.initData }
      });
      const data = await response.json();
      if (!response.ok || !data.success || !data.board) {
        throw new Error(data.error || "Could not load this board.");
      }
      cache.set(number, data.board);
      if (currentRequest === requestId && selectedBoard === number) {
        renderPreview(data.board, number);
        message.textContent = "Board #" + number + " selected for preview.";
      }
    } catch (error) {
      if (currentRequest === requestId) {
        message.textContent = error.message;
        preview.replaceChildren(Object.assign(document.createElement("p"), {textContent:"Board preview unavailable."}));
        previewLabel.textContent = "BOARD #" + number;
      }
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
    button.addEventListener("click", () => chooseBoard(number, button));
    choices.appendChild(button);
  }
})();