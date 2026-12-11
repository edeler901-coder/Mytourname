(() => {
  const telegram = window.Telegram && window.Telegram.WebApp;
  const choices = document.getElementById("boardChoices");
  const preview = document.getElementById("boardPreview");
  const selectedLabel = document.getElementById("selectedBoardNumber");
  const previewLabel = document.getElementById("previewBoardLabel");
  const message = document.getElementById("selectionMessage");
  let selectedBoard = null;

  if (telegram) {
    telegram.ready();
    telegram.expand();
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
    previewLabel.textContent = "BOARD #" + number;
  }

  function chooseBoard(number) {
    selectedBoard = number;
    selectedLabel.textContent = "#" + number;

    choices.querySelectorAll("button").forEach(item => {
      const active = Number(item.dataset.board) === number;
      item.classList.toggle("selected", active);
      item.setAttribute("aria-pressed", active ? "true" : "false");
    });

    try {
      const board = window.PlayBingoBoards.get(number);
      if (!board) throw new Error("Board " + number + " is unavailable.");
      if (selectedBoard !== number) return;
      renderPreview(board, number);
      message.textContent = "Board #" + number + " selected.";
    } catch (error) {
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

  if (!window.PlayBingoBoards) {
    message.textContent = "Local cartela data could not be loaded.";
    return;
  }

  if (!telegram || !telegram.initData) {
    message.textContent = "Open Play Bingo from the Bingo Champions Telegram bot.";
  }
})();
