const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("browser application JavaScript has valid syntax", () => {
  const appPath = path.join(__dirname, "..", "public", "app.js");
  const source = fs.readFileSync(appPath, "utf8");
  assert.doesNotThrow(() => new vm.Script(source, { filename: appPath }));
});
