const { generateBoard } = require("./boardCatalog");

const CATALOG_PATH = "gameConfig/playBingoBoardCatalog";
const SOURCE_PATH = "gameConfig/boardCatalog";
const LETTERS = ["B", "I", "N", "G", "O"];

async function ensurePlayBingoCatalog(db) {
  const sourceSnapshot = await db.ref(SOURCE_PATH).once("value");
  const source = sourceSnapshot.val() || {};
  const firstHundred = {};

  for (let number = 1; number <= 100; number += 1) {
    const entry = source[String(number)];
    if (!entry || !entry.card ||
        !LETTERS.every(letter => Array.isArray(entry.card[letter]) && entry.card[letter].length === 5)) {
      throw new Error("The original 1–100 cartela catalog is incomplete.");
    }
    firstHundred[String(number)] = entry;
  }

  const generated = {};
  const used = new Set(
    Object.values(firstHundred).map(entry => JSON.stringify(entry.card))
  );

  for (let number = 101; number <= 200; number += 1) {
    let attempt = 0;
    let card;
    let signature;
    do {
      card = generateBoard(number, attempt++);
      signature = JSON.stringify(card);
    } while (used.has(signature));
    used.add(signature);
    generated[String(number)] = { boardNumber: number, card };
  }

  const result = await db.ref(CATALOG_PATH).transaction(current => {
    const catalog = current || {};
    for (let number = 1; number <= 100; number += 1) {
      const key = String(number);
      if (!catalog[key]) catalog[key] = firstHundred[key];
    }
    for (let number = 101; number <= 200; number += 1) {
      const key = String(number);
      if (!catalog[key]) catalog[key] = generated[key];
    }
    return catalog;
  });

  if (!result.committed) throw new Error("Unable to initialize the Play Bingo cartela catalog.");
  return result.snapshot.val();
}

function formatBoards(catalog, start, end) {
  const boards = {};
  for (let number = start; number <= end; number += 1) {
    const entry = catalog[String(number)];
    const card = entry && entry.card;
    if (!card || !LETTERS.every(letter =>
      Array.isArray(card[letter]) && card[letter].length === 5
    )) {
      throw new Error("Play Bingo cartela " + number + " is unavailable.");
    }
    boards[String(number)] = {
      boardNumber: number,
      rows: Array.from({ length: 5 }, (_, row) =>
        LETTERS.map(letter => Number(card[letter][row]))
      )
    };
  }
  return boards;
}

module.exports = { ensurePlayBingoCatalog, formatBoards };
