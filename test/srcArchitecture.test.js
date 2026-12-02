const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const sourceRoot = path.join(__dirname, "..", "src");

function collectJavaScript(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return collectJavaScript(fullPath);
    return entry.isFile() && entry.name.endsWith(".js") ? [fullPath] : [];
  });
}

test("all JavaScript files under src pass Node syntax validation", () => {
  const files = collectJavaScript(sourceRoot);
  assert.ok(files.length > 0, "Expected JavaScript files under src.");
  for (const file of files) {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  }
});

test("all relative CommonJS imports under src resolve", () => {
  const files = collectJavaScript(sourceRoot);
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");
    const imports = [...source.matchAll(/require\(["'](\.[^"']+)["']\)/g)];
    for (const match of imports) {
      const base = path.resolve(path.dirname(file), match[1]);
      const candidates = [base, base + ".js", path.join(base, "index.js")];
      assert.ok(
        candidates.some(candidate => fs.existsSync(candidate)),
        file + " has unresolved import " + match[1]
      );
    }
  }
});

test("production Express app can be imported without Firebase secrets", () => {
  const app = require("../src/app");
  assert.equal(typeof app.listen, "function");
});
