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

test("active server JavaScript has valid syntax", () => {
  const serverPath = path.join(__dirname, "..", "src", "server.js");
  const source = fs.readFileSync(serverPath, "utf8");
  assert.doesNotThrow(() => new vm.Script(source, { filename: serverPath }));
});
