// Runs the end-to-end tests against the real app: the e2e build, driven over
// WebDriver by tauri-driver.
//
//   npm run build
//   cargo build -p silentsilo --features e2e   (CARGO_TARGET_DIR=target/e2e)
//   npm run test:app            (or: npm run test:app -- 1 9, only those files)
//
// Each test file is one computer: its own tauri-driver and its own folder
// for everything the app writes, in the order of their numbers. What they share is
// SILENTSILO_E2E_SHARED: the backup storage and a recovery code, so a later
// file can join the silo an earlier one made.
//
// MSEDGEDRIVER names msedgedriver.exe, the version of the installed WebView2;
// by default ../tools/msedgedriver/msedgedriver.exe beside the repositories.

import { spawn, spawnSync } from "node:child_process";
import { connect } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const app = resolve(root, "target/e2e/debug/silentsilo.exe");
const edge =
  process.env.MSEDGEDRIVER ?? resolve(root, "../tools/msedgedriver/msedgedriver.exe");
for (const [what, path] of [
  ["the e2e build", app],
  ["msedgedriver", edge],
]) {
  if (!existsSync(path)) {
    console.error(`${what} is not at ${path}`);
    process.exit(2);
  }
}

// SILENTSILO_E2E_RUNS keeps the run where CI can upload it on a failure.
const runs = process.env.SILENTSILO_E2E_RUNS ?? tmpdir();
mkdirSync(runs, { recursive: true });
const run = mkdtempSync(join(runs, "silentsilo-e2e-"));
const shared = join(run, "shared");
mkdirSync(shared);
console.log(`files under ${run}`);

const only = process.argv.slice(2);
const files = readdirSync(join(root, "e2e-app"))
  .filter((f) => f.endsWith(".test.mjs"))
  .filter((f) => only.length === 0 || only.some((n) => f.startsWith(`${n}-`)))
  .sort((a, b) => parseInt(a) - parseInt(b) || a.localeCompare(b));
/// Whether something answers on `port` on this machine.
function answers(port) {
  return new Promise((done) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
    socket.once("error", () => done(false));
  });
}

/// Polls `check` until it holds, for at most `ms`.
async function until(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((wait) => setTimeout(wait, 200));
  }
  return false;
}

// tauri-driver on 4444, the msedgedriver it starts on 4445.
const PORTS = [4444, 4445];

/// tauri-driver and the msedgedriver it started, both gone. Killing the
/// first alone left the second holding its port on Windows, which ends a
/// process and not its children, and the next file's driver failed to bind
/// it ("Only one usage of each socket address"): a red run with nothing
/// wrong in the app.
async function stop(driver) {
  const exited = new Promise((gone) => driver.once("exit", gone));
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(driver.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    driver.kill();
  }
  await exited;
  const free = async () => !(await Promise.all(PORTS.map(answers))).some(Boolean);
  if (!(await until(free, 15000))) console.error("a WebDriver port is still taken");
}

let failed = false;
for (const file of files) {
  const dir = join(run, file.replace(".test.mjs", ""));
  mkdirSync(dir);
  const env = {
    ...process.env,
    SILENTSILO_E2E_DIR: dir,
    SILENTSILO_E2E_SHARED: shared,
    SILENTSILO_E2E_APP: app,
    // The update check asks a server the test may run here, never the site.
    SILENTSILO_E2E_LATEST_JSON: "http://127.0.0.1:47391/latest.json",
    // Every save dialog answers this path; a test moves the file away after.
    SILENTSILO_E2E_SAVE_AS: join(dir, "saved"),
  };
  const driver = spawn("tauri-driver", ["--native-driver", edge], { env, stdio: "inherit" });
  if (!(await until(() => answers(4444), 15000))) {
    console.error("tauri-driver did not start");
    await stop(driver);
    failed = true;
    break;
  }
  const test = spawn(process.execPath, ["--test", join("e2e-app", file)], {
    cwd: root,
    env,
    stdio: "inherit",
  });
  const code = await new Promise((done) => test.on("exit", done));
  await stop(driver);
  if (code !== 0) {
    failed = true;
    break;
  }
}
process.exit(failed ? 1 : 0);
