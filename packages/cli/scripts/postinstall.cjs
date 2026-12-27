// Runs on every npm install. Re-pins the background entrypoints (Claude Code
// hooks and, on macOS, the heartbeat LaunchAgent) to the version being
// installed, so `npm i -g ccclub@latest` upgrades everything in one command.
// An already-newer pin is left alone: a leftover older package must not
// rewrite 0.9.x back to itself. Without the LaunchAgent half, a still-old
// heartbeat would keep rewriting the hooks back to its own version every 5
// minutes until the user ran ccclub.
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");
const pkg = require("../package.json");

// Mirror of getClaudeSettingsPath in src/claude-settings.ts, plus the default
// file: with CLAUDE_CONFIG_DIR set for some sessions and not for others, both
// can carry a hook, and a pin left behind in either keeps running.
function claudeSettingsPaths() {
  const defaultPath = path.join(os.homedir(), ".claude", "settings.json");
  const first = (process.env.CLAUDE_CONFIG_DIR || "").split(",").map((p) => p.trim()).find(Boolean);
  if (first == null) return [defaultPath];
  const dir = path.resolve(first === "~" || first.startsWith("~/") ? path.join(os.homedir(), first.slice(1)) : first);
  const configured = path.join(path.basename(dir) === "projects" ? path.dirname(dir) : dir, "settings.json");
  return Array.from(new Set([configured, defaultPath]));
}

const settingsPaths = claudeSettingsPaths();
const LEGACY_HOOK_COMMANDS = new Set([
  "ccclub sync --silent",
  "npx ccclub sync --silent",
  "npx --yes ccclub sync --silent",
  "npx ccclub@latest sync --silent",
  "npx --yes ccclub@latest sync --silent",
]);
const VERSIONED_HOOK_COMMAND = /^npx --yes ccclub@[0-9A-Za-z][0-9A-Za-z.+-]* sync --silent$/u;
const RUNTIME_HOOK_COMMAND = /^sh "\$HOME\/\.ccclub\/runtime\/.+ \|\| npx --yes ccclub@[0-9A-Za-z][0-9A-Za-z.+-]* sync --silent$/u;
const HOOK_EVENTS = ["SessionEnd", "Stop"];

const PLIST_NAME = "dev.ccclub.sync";
const PLIST_PATH = path.join(os.homedir(), "Library", "LaunchAgents", `${PLIST_NAME}.plist`);

// Anchored to the plist ProgramArguments entry and the npx hook command only;
// see the note on PINNED_PACKAGE in src/pin-version.ts.
const PINNED_PACKAGE =
  /<string>ccclub@([0-9A-Za-z][0-9A-Za-z.+-]*)<\/string>|npx --yes ccclub@([0-9A-Za-z][0-9A-Za-z.+-]*) sync/;
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const isManagedHookCommand = (command) =>
  typeof command === "string" &&
  (LEGACY_HOOK_COMMANDS.has(command) || VERSIONED_HOOK_COMMAND.test(command) || RUNTIME_HOOK_COMMAND.test(command));

// Mirror of packages/cli/src/pin-version.ts. pin-version.test.ts asserts the
// two comparators stay in lockstep — a drift would reintroduce the downgrade
// loop this script exists to close on `npm i -g`.
function extractPinnedVersion(text) {
  const match = typeof text === "string" ? text.match(PINNED_PACKAGE) : null;
  if (match == null) return null;
  return match[1] != null ? match[1] : match[2] != null ? match[2] : null;
}

function parseNpmVersion(version) {
  const match = VERSION.exec(version);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split(".") : null,
  };
}

function comparePreRelease(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const left = a[i];
    const right = b[i];
    if (left == null) return -1;
    if (right == null) return 1;
    const leftNum = /^\d+$/.test(left) ? Number(left) : null;
    const rightNum = /^\d+$/.test(right) ? Number(right) : null;
    if (leftNum != null && rightNum != null) {
      if (leftNum !== rightNum) return leftNum - rightNum;
      continue;
    }
    if (leftNum != null) return -1;
    if (rightNum != null) return 1;
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

function compareNpmVersions(a, b) {
  const left = parseNpmVersion(a);
  const right = parseNpmVersion(b);
  if (!left || !right) return null;
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;
  if (left.pre == null && right.pre == null) return 0;
  if (left.pre == null) return 1;
  if (right.pre == null) return -1;
  return comparePreRelease(left.pre, right.pre);
}

function isNewerPin(installed, current) {
  if (installed == null) return false;
  const cmp = compareNpmVersions(installed, current);
  return cmp != null && cmp > 0;
}

function shouldKeepExistingPlist(existing, version) {
  if (existing === buildPlist(version)) return true;
  return isNewerPin(extractPinnedVersion(existing), version);
}

// Mirror of backgroundCommand in src/runtime.ts.
function backgroundCommand(version) {
  return `sh "$HOME/.ccclub/runtime/${version}/sync.sh" || npx --yes ccclub@${version} sync --silent`;
}

// Mirror of the hook group installEventHook writes in src/hook.ts (an ESM
// module this CJS script can't import); hookEntries there explains the second
// entry. The timeout must equal that file's HOOK_TIMEOUT_SECONDS: 30 killed a
// first cold scan before the scan cache was written, so the next hook started
// from nothing and was killed again. hook.test.ts asserts the two groups stay
// deep-equal.
const HOOK_TIMEOUT_SECONDS = 120;

function buildHookGroup(version, platform = process.platform) {
  const npx = { type: "command", command: `npx --yes ccclub@${version} sync --silent` };
  const options = { async: true, timeout: HOOK_TIMEOUT_SECONDS };
  return {
    matcher: "",
    hooks: platform === "win32"
      ? [{ ...npx, ...options }]
      : [
          { type: "command", command: backgroundCommand(version), ...options },
          { ...npx, if: "Never", ...options },
        ],
  };
}

const RUNTIME_ROOT = path.join(os.homedir(), ".ccclub", "runtime");

// Mirror of installRuntime and pruneRuntimes in src/runtime.ts: what the hook
// and the heartbeat run, copied from the package being installed.
function updateRuntime() {
  if (process.platform === "win32") return;
  // Under sudo with the user's HOME, these would be root's files in a place
  // the user's own syncs have to be able to write. They will put them there.
  if (process.getuid() === 0 && fs.statSync(os.homedir()).uid !== 0) return;

  const place = (file, content) => {
    try { if (fs.readFileSync(file).equals(content)) return; } catch { /* not there yet */ }
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  };
  const dir = path.join(RUNTIME_ROOT, pkg.version);
  const bundle = fs.readFileSync(path.join(__dirname, "..", "dist", "sync-cli.js"));
  const launcher = fs.readFileSync(path.join(__dirname, "sync.sh"));
  const node = path.join(stableNodeBinDir(), "node");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  place(path.join(dir, "ccclub.mjs"), bundle);
  place(path.join(dir, "node-path"), Buffer.from(`${fs.existsSync(node) ? node : process.versions.bun == null ? process.execPath : ""}\n`));
  place(path.join(dir, "sync.sh"), launcher);

  for (const version of fs.readdirSync(RUNTIME_ROOT)) {
    if (version === pkg.version) continue;
    const cmp = compareNpmVersions(version, pkg.version);
    if (cmp != null && cmp > 0) continue;
    fs.rmSync(path.join(RUNTIME_ROOT, version), { recursive: true, force: true });
  }
}

function updateHooks() {
  for (const settingsPath of settingsPaths) {
    // One unreadable file must not keep the other from being re-pinned.
    try { updateHooksIn(settingsPath); } catch { /* ignore */ }
  }
}

function updateHooksIn(settingsPath) {
  // Only install hooks if the user has Claude Code configured.
  if (!fs.existsSync(settingsPath)) return;

  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
  if (!settings.hooks) settings.hooks = {};

  let changed = false;

  for (const event of HOOK_EVENTS) {
    const eventHooks = settings.hooks[event] || [];
    const managed = eventHooks.flatMap((g) =>
      (g && typeof g === "object" && Array.isArray(g.hooks) ? g.hooks : [])
        .filter((h) => h && typeof h === "object" && isManagedHookCommand(h.command))
        .map((h) => ({ command: h.command, if: h.if, hasMatcher: g.matcher !== undefined })),
    );
    const wanted = buildHookGroup(pkg.version).hooks;
    if (
      managed.length === wanted.length &&
      managed.every((h, at) => h.hasMatcher && h.command === wanted[at].command && h.if === wanted[at].if)
    ) continue;

    // A leftover older package must not pin hooks backward over a newer CLI.
    if (managed.some((m) => isNewerPin(extractPinnedVersion(m.command), pkg.version))) continue;

    // Remove every ccclub-managed hook while preserving unrelated commands
    // that happen to share the same group.
    settings.hooks[event] = eventHooks.flatMap((g) => {
      if (!g || typeof g !== "object") return [g];
      if (!Array.isArray(g.hooks)) return [g];
      const hooks = g.hooks.filter((h) => !isManagedHookCommand(h && typeof h === "object" ? h.command : undefined));
      return hooks.length > 0 ? [{ ...g, hooks }] : [];
    });

    settings.hooks[event].push(buildHookGroup(pkg.version));

    changed = true;
  }

  if (changed) {
    atomicWrite(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  }
}

// Mirror of followLink in src/fs-utils.ts.
function followLink(file) {
  try { return fs.realpathSync(file); } catch { /* missing, or a dangling link */ }
  try { return path.resolve(path.dirname(file), fs.readlinkSync(file)); } catch { return file; }
}

// Mirror of atomicWriteFile in src/fs-utils.ts: Claude Code reads
// settings.json while we write, and a plain write truncates first. Writes
// through a symlink rather than replacing it, and keeps the file's mode.
function atomicWrite(file, data) {
  const target = followLink(file);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : null;
    fs.writeFileSync(tmp, data, { mode: mode ?? 0o666 });
    if (mode != null) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean up */ }
    throw err;
  }
}

function xmlEscape(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Mirror of stableNodeBinDir in src/runtime.ts: Homebrew's versioned Cellar
// directory is gone after the next `brew upgrade`, its opt link is not.
function stableNodeBinDir(execPath = process.execPath, exists = fs.existsSync) {
  const keg = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/u.exec(execPath);
  if (keg != null) {
    const optBin = `${keg[1]}/opt/${keg[2]}/bin`;
    if (exists(`${optBin}/node`)) return optBin;
  }
  return path.dirname(execPath);
}

// Mirror of getPlist in src/heartbeat.ts (an ESM module this CJS script can't
// import). heartbeat.test.ts asserts the two stay byte-identical — a drift
// would only cause one harmless rewrite on the next sync, but keep them same.
function buildPlist(version) {
  const logPath = path.join(os.homedir(), ".ccclub", "sync.log");
  const pathEnv = `${stableNodeBinDir()}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_NAME}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${xmlEscape(backgroundCommand(version))}</string>
  </array>
  <key>StartInterval</key>
  <integer>300</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(pathEnv)}</string>
  </dict>
</dict>
</plist>`;
}

// Mirror of runsUnder in src/heartbeat.ts.
function runsUnder(psOutput, pid, ancestor) {
  const parents = new Map();
  for (const line of psOutput.split("\n")) {
    const [child, parent] = line.trim().split(/\s+/u).map(Number);
    if (child > 0) parents.set(child, parent);
  }
  const seen = new Set();
  for (let current = pid; current != null && !seen.has(current); current = parents.get(current)) {
    if (current === ancestor) return true;
    seen.add(current);
  }
  return false;
}

// Mirror of isInsideHeartbeatJob in src/heartbeat.ts, which explains why the
// environment cannot answer this.
function isInsideHeartbeatJob() {
  const read = (command, args) =>
    execFileSync(command, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 });
  let job;
  try {
    job = read("launchctl", ["print", `gui/${process.getuid()}/${PLIST_NAME}`]);
  } catch {
    return false; // not loaded
  }
  const pid = /^\s*pid = (\d+)$/mu.exec(job);
  if (pid == null) return false;
  try {
    return runsUnder(read("ps", ["-axo", "pid=,ppid="]), process.pid, Number(pid[1]));
  } catch {
    return true;
  }
}

function updateHeartbeat() {
  // Only refresh an EXISTING heartbeat: whether one should exist at all is
  // init/join/sync's decision, not npm's.
  if (process.platform !== "darwin") return;
  if (!fs.existsSync(PLIST_PATH)) return;

  const plist = buildPlist(pkg.version);
  const existing = fs.readFileSync(PLIST_PATH, "utf-8");
  if (shouldKeepExistingPlist(existing, pkg.version)) return;

  atomicWrite(PLIST_PATH, plist);
  // npx installs a version it has not cached yet, so this script can run
  // inside the heartbeat's own job. Unloading that job there kills npm halfway
  // through and leaves the agent unloaded; see installHeartbeat in
  // src/heartbeat.ts.
  if (isInsideHeartbeatJob()) return;
  // Reload so launchd picks up the new pin now; failures (SSH session, CI)
  // self-heal at next login via RunAtLoad.
  for (const action of ["unload", "load"]) {
    try {
      execFileSync("launchctl", [action, PLIST_PATH], { stdio: "ignore", timeout: 10000 });
    } catch { /* non-fatal */ }
  }
}

/**
 * Whether this machine syncs on its own. `ccclub uninstall` records that it
 * must not (autoSync in src/config.ts), and npm runs this script on every
 * later install, npx included. No config means nobody has set ccclub up, or
 * they have deleted it: a hook would have nothing to sync either way.
 */
function isAutoSyncOn() {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".ccclub", "config.json"), "utf-8"));
    return config.autoSync !== false;
  } catch {
    return false;
  }
}

/**
 * Whether this is the repository rather than a package npm unpacked. `pnpm
 * install` in a checkout runs this script as well, and used to point the
 * developer's own hooks and LaunchAgent at whatever branch was checked out.
 * Told apart by content, not by path: the published tarball never carries
 * `src` (see "files" in package.json), while global installs differ in layout
 * between npm, npx, pnpm, yarn and bun.
 */
function isSourceCheckout(packageDir = path.join(__dirname, "..")) {
  return fs.existsSync(path.join(packageDir, "src"));
}

function main() {
  if (isSourceCheckout()) return;
  if (!isAutoSyncOn()) return;
  // Each step fails silently and independently — a broken settings.json must
  // not break `npm install`, and hooks can be repaired later via ccclub.
  // The runtime comes first, since the other two run it.
  try { updateRuntime(); } catch { /* they fall back to npx */ }
  try { updateHooks(); } catch { /* ignore */ }
  try { updateHeartbeat(); } catch { /* ignore */ }
}

module.exports = {
  buildPlist,
  stableNodeBinDir,
  runsUnder,
  buildHookGroup,
  updateRuntime,
  updateHooks,
  updateHeartbeat,
  PLIST_NAME,
  extractPinnedVersion,
  compareNpmVersions,
  isNewerPin,
  shouldKeepExistingPlist,
};

if (require.main === module) main();
