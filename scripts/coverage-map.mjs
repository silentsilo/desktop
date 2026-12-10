// The coverage map: every command the app registers, and whether a test
// reaches it.
//
//   node scripts/coverage-map.mjs
//     Static check, fast, for every push: each exception in
//     e2e/coverage-map.json names a registered command, and every Playwright
//     spec imports `test` from e2e/fixtures.ts (which records the calls).
//
//   node scripts/coverage-map.mjs --calls test-results <e2e run dir> [--out report.md]
//     After `npx playwright test` and `npm run test:app`: reads every
//     calls.txt under the folders given (the mock backend's, per test, and
//     the e2e build's, per computer) and fails on any command no test
//     reached and no exception explains.

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return [];
  const values = [];
  for (let j = i + 1; j < args.length && !args[j].startsWith("--"); j++) values.push(args[j]);
  return values;
};

// What the app registers, from the generate_handler! list in lib.rs.
const lib = readFileSync(join(root, "src-tauri/src/lib.rs"), "utf8");
const start = lib.indexOf("generate_handler![");
const list = lib.slice(lib.indexOf("[", start) + 1, lib.indexOf("]", start));
const registered = new Map();
for (const item of list.replace(/\/\/.*$/gm, "").split(",")) {
  const path = item.trim();
  if (!path) continue;
  const parts = path.split("::");
  const name = parts.pop();
  registered.set(name, parts.filter((p) => p !== "commands").join("::") || "lib");
}

const mapFile = join(root, "e2e/coverage-map.json");
const map = JSON.parse(readFileSync(mapFile, "utf8"));
const exceptions = map.exceptions ?? {};
const STATUSES = new Set(["manual", "remove"]);

const problems = [];
for (const [name, entry] of Object.entries(exceptions)) {
  if (!registered.has(name))
    problems.push(`coverage-map.json: ${name} is not a registered command`);
  if (!STATUSES.has(entry.status))
    problems.push(`coverage-map.json: ${name} has status "${entry.status}"`);
  if (!entry.why) problems.push(`coverage-map.json: ${name} says no why`);
}
for (const spec of readdirSync(join(root, "e2e")).filter((f) => f.endsWith(".spec.ts"))) {
  const text = readFileSync(join(root, "e2e", spec), "utf8");
  if (/import\s*\{[^}]*\btest\b[^}]*\}\s*from\s*"@playwright\/test"/.test(text)) {
    problems.push(
      `e2e/${spec}: imports test from @playwright/test, not ./fixtures, so its calls are not recorded`,
    );
  }
}

// Commands the mock backend has a handler for: only those can be reached
// by the Playwright flows.
const mock = readFileSync(join(root, "src/dev/mockBackend.ts"), "utf8");
const mocked = (name) => new RegExp(`^\\s+(?:"${name}"|${name})\\s*:`, "m").test(mock);

const callDirs = option("--calls");
if (callDirs.length === 0) {
  const unmocked = [...registered.keys()].filter((c) => !mocked(c) && !exceptions[c]);
  console.log(`${registered.size} commands, ${Object.keys(exceptions).length} exceptions`);
  console.log(`not in the mock backend (only the e2e build can reach them): ${unmocked.length}`);
  finish();
}

function callFiles(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...callFiles(path));
    else if (name === "calls.txt") found.push(path);
  }
  return found;
}

// Which tests reached each command, mock runs and real-app runs apart. A
// calls.txt from the e2e build sits in a folder named for its test file.
const byMock = new Map();
const byApp = new Map();
for (const dir of callDirs) {
  if (!existsSync(dir)) {
    problems.push(`${dir} does not exist`);
    continue;
  }
  for (const file of callFiles(resolve(dir))) {
    const app = /silentsilo-e2e-/.test(file);
    const target = app ? byApp : byMock;
    const label = file.split(/[\\/]/).at(-2);
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const name = line.trim();
      if (!name) continue;
      if (!target.has(name)) target.set(name, new Set());
      target.get(name).add(label);
    }
  }
}

const rows = [...registered].map(([name, area]) => ({
  name,
  area,
  mock: byMock.get(name)?.size ?? 0,
  app: byApp.get(name)?.size ?? 0,
  exception: exceptions[name],
}));
const reached = rows.filter((r) => r.mock || r.app);
const excepted = rows.filter((r) => !r.mock && !r.app && r.exception);
const missing = rows.filter((r) => !r.mock && !r.app && !r.exception);
for (const r of rows) {
  if (r.exception?.status === "remove" && (r.mock || r.app)) {
    problems.push(`${r.name} is marked remove, yet a test reached it`);
  }
}
const unknown = [...new Set([...byMock.keys(), ...byApp.keys()])].filter(
  (c) => !registered.has(c) && !c.startsWith("plugin:"),
);

const pct = (n) => `${Math.round((100 * n) / rows.length)}%`;
const lines = [
  "# Coverage map, desktop",
  "",
  `Commands registered: ${rows.length}. Reached by a test: ${reached.length} (${pct(reached.length)}).`,
  `Reached on the real app (e2e build): ${rows.filter((r) => r.app).length}.` +
    ` Reached only on the mock backend: ${rows.filter((r) => r.mock && !r.app).length}.`,
  `Exceptions: ${excepted.length}. Not reached and not explained: ${missing.length}.`,
  "",
  "| Area | Command | Mock tests | Real app | Note |",
  "|---|---|---|---|---|",
  ...rows
    .sort((a, b) => a.area.localeCompare(b.area) || a.name.localeCompare(b.name))
    .map((r) => {
      const note = r.exception
        ? `${r.exception.status}: ${r.exception.why}`
        : !r.mock && !r.app
          ? `**not reached**${mocked(r.name) ? "" : ", not mocked"}`
          : "";
      return `| ${r.area} | \`${r.name}\` | ${r.mock || ""} | ${r.app ? "yes" : ""} | ${note} |`;
    }),
];
if (unknown.length) lines.push("", `Called but not registered: ${unknown.join(", ")}`);
const report = lines.join("\n") + "\n";

const out = option("--out")[0];
if (out) writeFileSync(out, report);
console.log(lines.slice(0, 5).join("\n"));
for (const r of missing) problems.push(`not reached and not explained: ${r.name} (${r.area})`);
finish();

function finish() {
  for (const p of problems) console.error(p);
  process.exit(problems.length ? 1 : 0);
}
