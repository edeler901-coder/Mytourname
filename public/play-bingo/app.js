(() => {
  // Static Play Bingo presentation only. No game, wallet, API, or server actions.
  const telegram = window.Telegram && window.Telegram.WebApp;
  if (telegram) {
    telegram.ready();
    telegram.expand();
  }
  const choices = document.getElementById("boardChoices");
  if (choices) {
    const fragment = document.createDocumentFragment();
    for (let number = 1; number <= 100; number += 1) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "board-choice";
      item.textContent = String(number);
      item.setAttribute("aria-label", "Cartela " + number);
      fragment.appendChild(item);
    }
    choices.replaceChildren(fragment);
  }
  const called = document.getElementById("calledNumbersBoard");
  if (called) {
    const fragment = document.createDocumentFragment();
    for (let number = 1; number <= 75; number += 1) {
      const item = document.createElement("span");
      item.className = "called-number";
      item.textContent = String(number);
      fragment.appendChild(item);
    }
    called.replaceChildren(fragment);
  }
  const extra = document.getElementById("additionalBoardChoices");
  if (extra) {
    const fragment = document.createDocumentFragment();
    for (let number = 101; number <= 200; number += 1) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "additional-board-choice";
      item.textContent = String(number);
      fragment.appendChild(item);
    }
    extra.replaceChildren(fragment);
  }
  const wallet = document.getElementById("playWalletBalance");
  const bonus = document.getElementById("playBonusBalance");
  if (wallet) wallet.textContent = "—";
  if (bonus) bonus.textContent = "—";
})();