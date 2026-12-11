(() => {
  "use strict";

  const COLUMNS = {
    B: [1, 15],
    I: [16, 30],
    N: [31, 45],
    G: [46, 60],
    O: [61, 75]
  };

  function seededRandom(seed) {
    let state = seed >>> 0;
    return function () {
      state += 0x6D2B79F5;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hashSeed(value) {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
  }

  function shuffle(items, random) {
    const result = [...items];
    for (let i = result.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  }

  function generateBoard(boardNumber, attempt = 0) {
    const seed = hashSeed(
      `BINGO-CHAMPIONS-BOARD-V1-${boardNumber}-${attempt}`
    );
    const random = seededRandom(seed);
    const card = {};

    for (const [letter, range] of Object.entries(COLUMNS)) {
      const numbers = [];
      for (let number = range[0]; number <= range[1]; number++) {
        numbers.push(number);
      }
      card[letter] = shuffle(numbers, random).slice(0, 5);
    }

    card.N[2] = 0;
    return card;
  }

  const boards = {};
  const usedLayouts = new Set();

  for (let number = 1; number <= 100; number++) {
    let attempt = 0;
    let card;
    let signature;
    do {
      card = generateBoard(number, attempt++);
      signature = JSON.stringify(card);
    } while (usedLayouts.has(signature));

    usedLayouts.add(signature);
    boards[number] = {
      boardNumber: number,
      rows: Array.from({ length: 5 }, (_, row) =>
        ["B", "I", "N", "G", "O"].map(letter => card[letter][row])
      )
    };
  }

  window.PlayBingoBoards = Object.freeze({
    get(number) {
      return boards[Number(number)] || null;
    }
  });
})();
