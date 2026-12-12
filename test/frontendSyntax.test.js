const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function assertJavaScriptFilesParse(relativePaths) {
  for (const relativePath of relativePaths) {
    const filePath = path.join(__dirname, "..", relativePath);
    const source = fs.readFileSync(filePath, "utf8");
    assert.doesNotThrow(
      () => new vm.Script(source, { filename: filePath }),
      relativePath + " must have valid JavaScript syntax"
    );
  }
}

test("browser application JavaScript has valid syntax", () => {
  assertJavaScriptFilesParse(["public/app.js", "public/play-bingo/app.js"]);
});

test("server JavaScript has valid syntax", () => {
  assertJavaScriptFilesParse([
    "src/server.js",
    "src/app.js",
    "src/routes/playBingoRoutes.js"
  ]);
});
