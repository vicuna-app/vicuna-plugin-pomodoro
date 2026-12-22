import os from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createInterface } from "node:readline";
import { execFileSync, spawn } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");

function read(rel) {
  return fs.readFileSync(path.join(root, rel), "utf8");
}

function extractInlineScript(html) {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(matches.length, 1, "Expected exactly one inline <script> tag");
  return matches[0][1];
}

test("vicuna-plugin.json is valid and references existing files", () => {
  const manifest = JSON.parse(read("vicuna-plugin.json"));
  assert.equal(manifest.id, "pomodoro");
  assert.equal(manifest.name, "Pomodoro Timer");
  assert.equal(manifest.version, "0.4.1");
  assert.ok(typeof manifest.description === "string" && manifest.description.length > 0);
  assert.equal(manifest.icon, "pomodoro.svg");
  assert.ok(Array.isArray(manifest.panels) && manifest.panels.length === 1);
  assert.deepEqual(manifest.panels[0], {
    id: "timer",
    title: "Pomodoro",
    icon: "pomodoro.svg",
    entry: "pomodoro.html",
  });
  assert.ok(fs.existsSync(path.join(root, manifest.icon)));
  assert.ok(fs.existsSync(path.join(root, manifest.panels[0].entry)));
});

test("pomodoro.svg is valid and satisfies Vicuna icon allowlist rules", () => {
  const svg = read("pomodoro.svg").trim();
  assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"));
  assert.ok(svg.includes('viewBox="0 0 32 32"'));
  assert.equal(/\bstyle\s*=/.test(svg), false, "SVG must not use style=");
  assert.equal(/\bon[a-z]+\s*=/i.test(svg), false, "SVG must not use on* handlers");
  assert.equal(svg.includes("&"), false, "SVG must not contain & entities");
  assert.equal(/\bhref\s*=/i.test(svg), false, "SVG must not contain external hrefs");
  // Ensure only simple shape/container tags are used
  const tags = [...svg.matchAll(/<\/?([a-zA-Z0-9:-]+)/g)].map((m) => m[1]);
  const allowed = new Set(["svg", "circle", "rect", "path"]);
  for (const tag of tags) {
    assert.ok(allowed.has(tag), `Disallowed SVG tag: ${tag}`);
  }
});

test("pomodoro.html has zero external network URLs and valid JS syntax", () => {
  const html = read("pomodoro.html");
  assert.equal(/https?:\/\//i.test(html), false, "pomodoro.html must not contain http:// or https:// URLs");
  const script = extractInlineScript(html);

  // Verify syntax with node --check via stdin
  execFileSync(process.execPath, ["--check", "--input-type=commonjs"], {
    input: script,
    stdio: ["pipe", "pipe", "pipe"],
  });
});

function createHarness({ initialStorage = {}, nowMs = Date.UTC(2026, 10, 28, 12, 0, 0) } = {}) {
  const html = read("pomodoro.html");
  const script = extractInlineScript(html);

  let currentNow = nowMs;
  const storage = new Map(Object.entries(initialStorage));
  const sentMessages = [];
  const titleHistory = [];
  const listeners = { window: new Map(), document: new Map() };
  const intervals = new Map();
  let nextIntervalId = 1;

  function makeEl(id = "", tagName = "DIV", extra = {}) {
    const classes = new Set(extra.classes || []);
    const attrs = new Map(Object.entries(extra.attrs || {}));
    const elListeners = new Map();
    return {
      id,
      tagName,
      value: extra.value ?? "",
      checked: extra.checked ?? false,
      textContent: "",
      title: "",
      dataset: { ...(extra.dataset || {}) },
      style: {
        _props: new Map(),
        width: "",
        colorScheme: "",
        setProperty(k, v) { this._props.set(k, v); },
      },
      classList: {
        add(c) { classes.add(c); },
        remove(c) { classes.delete(c); },
        contains(c) { return classes.has(c); },
        toggle(c, force) {
          if (force === undefined) {
            if (classes.has(c)) { classes.delete(c); return false; }
            classes.add(c); return true;
          }
          if (force) classes.add(c); else classes.delete(c);
          return Boolean(force);
        },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k); },
      addEventListener(type, fn) {
        if (!elListeners.has(type)) elListeners.set(type, []);
        elListeners.get(type).push(fn);
      },
      click() {
        for (const fn of elListeners.get("click") || []) fn({ target: this, preventDefault() {} });
      },
    };
  }

  const modeBtns = [
    makeEl("", "BUTTON", { dataset: { mode: "pomodoro" } }),
    makeEl("", "BUTTON", { dataset: { mode: "short" } }),
    makeEl("", "BUTTON", { dataset: { mode: "long" } }),
    makeEl("", "BUTTON", { dataset: { mode: "countup" } }),
  ];

  const byId = {
    browserBtn: makeEl("browserBtn", "BUTTON"), browserNote: makeEl("browserNote"), localOnly: makeEl("localOnly", "INPUT"),
    clock: makeEl("clock"),
    progressFill: makeEl("progressFill"),
    startPauseBtn: makeEl("startPauseBtn", "BUTTON"),
    resetBtn: makeEl("resetBtn", "BUTTON", { classes: ["hidden"] }),
    skipBtn: makeEl("skipBtn", "BUTTON"),
    countBtn: makeEl("countBtn", "BUTTON"),
    statusText: makeEl("statusText"),
    settingsToggle: makeEl("settingsToggle", "BUTTON"),
    settingsPanel: makeEl("settingsPanel"),
    settingsClose: makeEl("settingsClose", "BUTTON"),
    saveSettingsBtn: makeEl("saveSettingsBtn", "BUTTON"),
    testChimeBtn: makeEl("testChimeBtn", "BUTTON"),
    inPomodoro: makeEl("inPomodoro", "INPUT", { value: "25" }),
    inShort: makeEl("inShort", "INPUT", { value: "5" }),
    inLong: makeEl("inLong", "INPUT", { value: "15" }),
    inInterval: makeEl("inInterval", "INPUT", { value: "4" }),
    inAutoBreaks: makeEl("inAutoBreaks", "INPUT", { checked: false }),
    inAutoPomodoros: makeEl("inAutoPomodoros", "INPUT", { checked: false }),
    inChime: makeEl("inChime", "INPUT", { checked: true }),
  };

  const docEl = makeEl("html", "HTML", { dataset: { theme: "light", mode: "pomodoro" } });
  const document = {
    title: "Pomodoro",
    documentElement: docEl,
    getElementById(id) { return byId[id] || null; },
    querySelectorAll(sel) { return sel === ".mode-btn" ? modeBtns : []; },
    addEventListener(type, fn) {
      if (!listeners.document.has(type)) listeners.document.set(type, []);
      listeners.document.get(type).push(fn);
    },
  };

  function dispatchMessage(data) {
    for (const fn of listeners.window.get("message") || []) {
      fn({ source: parentObj, data });
    }
  }

  const parentObj = {
    postMessage(msg) {
      sentMessages.push(msg);
      if (msg.method === "getTheme") {
        queueMicrotask(() => dispatchMessage({ vicuna: 1, id: msg.id, result: { base: "dark", vars: { "--bg": "#111" } } }));
      } else if (msg.method === "action" || msg.method === "open") {
        const result = msg.method === "action" ? { content: '{"url":"https://timer.example/secret/"}' }
          : sentMessages.filter(m => m.method === "open").length > 1;
        queueMicrotask(() => dispatchMessage({ vicuna: 1, id: msg.id, result }));
      } else if (msg.method === "storage.get") {
        const val = storage.has(msg.params.key) ? structuredClone(storage.get(msg.params.key)) : null;
        queueMicrotask(() => dispatchMessage({ vicuna: 1, id: msg.id, result: val }));
      } else if (msg.method === "storage.set") {
        storage.set(msg.params.key, structuredClone(msg.params.value));
        queueMicrotask(() => dispatchMessage({ vicuna: 1, id: msg.id, result: true }));
      } else if (msg.method === "setTitle") {
        titleHistory.push(msg.params.title);
        queueMicrotask(() => dispatchMessage({ vicuna: 1, id: msg.id, result: true }));
      } else {
        queueMicrotask(() => dispatchMessage({ vicuna: 1, id: msg.id, error: "unknown method" }));
      }
    },
  };

  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(currentNow);
      else super(...args);
    }
    static now() { return currentNow; }
  }

  const sandbox = {
    document,
    parent: parentObj,
    Date: FakeDate,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Map,
    Promise,
    Error,
    addEventListener(type, fn) {
      if (!listeners.window.has(type)) listeners.window.set(type, []);
      listeners.window.get(type).push(fn);
    },
    setInterval(fn, ms) {
      const id = nextIntervalId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
  };
  sandbox.window = sandbox;

  vm.runInNewContext(script, sandbox);

  async function flush() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }

  function advanceMs(ms) {
    currentNow += ms;
    for (const { fn } of [...intervals.values()]) fn();
  }

  return {
    byId,
    modeBtns,
    docEl,
    storage,
    sentMessages,
    titleHistory,
    dispatchMessage,
    flush,
    advanceMs,
    getNow: () => currentNow,
  };
}

test("timer uses global storage, ignores context events, and formats/deduplicates setTitle", async () => {
  const h = createHarness();
  await h.flush();

  assert.equal(h.byId.clock.textContent, "25:00");
  assert.equal(h.docEl.dataset.theme, "dark");
  assert.deepEqual(h.titleHistory, ["Pomodoro"]);

  // Workspace context events must be ignored
  h.dispatchMessage({ vicuna: 1, event: "context", data: { workspace: "/tmp/other" } });
  await h.flush();
  assert.equal(h.byId.clock.textContent, "25:00");

  // Start timer
  h.byId.startPauseBtn.click();
  await h.flush();
  assert.equal(h.byId.startPauseBtn.textContent, "PAUSE");
  assert.equal(h.titleHistory.at(-1), "25:00 - Time to focus!");

  // Multiple 250ms ticks within the same second should NOT spam setTitle
  const countBefore = h.titleHistory.length;
  h.advanceMs(250);
  h.advanceMs(250);
  assert.equal(h.titleHistory.length, countBefore);

  // Crossing a 1-second boundary updates clock and setTitle once
  h.advanceMs(600);
  await h.flush();
  assert.equal(h.byId.clock.textContent, "24:59");
  assert.equal(h.titleHistory.at(-1), "24:59 - Time to focus!");

  // Storage keys must be global ("state"), never workspace-scoped
  assert.ok(h.storage.has("state"));
  for (const key of h.storage.keys()) {
    assert.ok(key === "state" || key === "settings", `Unexpected storage key: ${key}`);
  }
});

test("timer completes drift-free, increments count, and cycles to long break at interval", async () => {
  const startMs = Date.UTC(2026, 10, 28, 12, 0, 0);
  const h = createHarness({
    nowMs: startMs,
    initialStorage: {
      settings: {
        pomodoroMin: 1,
        shortBreakMin: 1,
        longBreakMin: 2,
        longBreakInterval: 2,
        autoStartBreaks: false,
        autoStartPomodoros: false,
        chimeEnabled: false,
      },
    },
  });
  await h.flush();
  assert.equal(h.byId.clock.textContent, "01:00");

  // First pomodoro -> Short Break
  h.byId.startPauseBtn.click();
  h.advanceMs(60_000);
  await h.flush();
  assert.equal(h.docEl.dataset.mode, "short");
  assert.equal(h.byId.clock.textContent, "01:00");
  assert.equal(h.byId.countBtn.textContent, "#1");
  assert.equal(h.byId.statusText.textContent, "Time for a break!");

  // Start short break and check break tab title
  h.byId.startPauseBtn.click();
  h.advanceMs(4000);
  await h.flush();
  assert.equal(h.byId.clock.textContent, "00:56");
  assert.equal(h.titleHistory.at(-1), "00:56 - Time for a break!");

  // Complete short break -> back to pomodoro #2
  h.advanceMs(56_000);
  await h.flush();
  assert.equal(h.docEl.dataset.mode, "pomodoro");
  assert.equal(h.byId.countBtn.textContent, "#2");

  // Second pomodoro -> Long Break (interval = 2)
  h.byId.startPauseBtn.click();
  h.advanceMs(60_000);
  await h.flush();
  assert.equal(h.docEl.dataset.mode, "long");
  assert.equal(h.byId.clock.textContent, "02:00");
  assert.equal(h.storage.get("state").completedCount, 2);
});

test("updating settings while idle immediately updates displayed duration", async () => {
  const h = createHarness();
  await h.flush();
  assert.equal(h.byId.clock.textContent, "25:00");

  h.byId.settingsToggle.click();
  h.byId.inPomodoro.value = "30";
  h.byId.saveSettingsBtn.click();
  await h.flush();

  assert.equal(h.byId.clock.textContent, "30:00");
  assert.equal(h.storage.get("settings").pomodoroMin, 30);
});

test("restores a running timer across reload without drift and finishes expired timers cleanly", async () => {
  const now = Date.UTC(2026, 10, 28, 12, 0, 0);
  const today = (() => {
    const d = new Date(now);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  })();

  // Still running (90s left)
  const h1 = createHarness({
    nowMs: now,
    initialStorage: {
      state: {
        mode: "pomodoro",
        running: true,
        endAt: now + 90_000,
        remainingSec: 1500,
        completedCount: 1,
        dateKey: today,
      },
    },
  });
  await h1.flush();
  assert.equal(h1.byId.clock.textContent, "01:30");
  assert.equal(h1.byId.startPauseBtn.textContent, "PAUSE");
  assert.equal(h1.titleHistory.at(-1), "01:30 - Time to focus!");

  // Already expired while closed
  const h2 = createHarness({
    nowMs: now,
    initialStorage: {
      state: {
        mode: "pomodoro",
        running: true,
        endAt: now - 5_000,
        remainingSec: 10,
        completedCount: 0,
        dateKey: today,
      },
    },
  });
  await h2.flush();
  assert.equal(h2.docEl.dataset.mode, "short");
  assert.equal(h2.byId.startPauseBtn.textContent, "START");
  assert.equal(h2.storage.get("state").completedCount, 1);
});

test("Stopwatch preserves fractional seconds, resumes after reload and never completes a phase", async () => {
  const h = createHarness();
  await h.flush();
  h.modeBtns[3].click();
  assert.equal(h.byId.clock.textContent, "00:00");
  h.byId.startPauseBtn.click();
  h.advanceMs(1750);
  h.byId.startPauseBtn.click();
  h.advanceMs(5000);
  assert.equal(h.byId.clock.textContent, "00:01");
  h.byId.startPauseBtn.click();
  h.advanceMs(250);
  assert.equal(h.titleHistory.at(-1), "00:02 - Stopwatch");
  await h.flush();
  const restored = createHarness({
    initialStorage: Object.fromEntries(h.storage),
    nowMs: h.getNow() + 3600000,
  });
  await restored.flush();
  assert.equal(restored.byId.clock.textContent, "60:02");
  restored.advanceMs(1000);
  assert.equal(restored.byId.clock.textContent, "60:03");
  restored.byId.resetBtn.click();
  restored.advanceMs(5000);
  assert.equal(restored.byId.clock.textContent, "00:00");
  restored.modeBtns[0].click();
  assert.equal(restored.byId.clock.textContent, "25:00");
  assert.equal(restored.byId.countBtn.textContent, "#1");
});

const platform = ({ darwin: "macos", win32: "windows" })[process.platform] ?? process.platform;
const arch = ({ x64: "x86_64", arm64: "aarch64" })[process.arch];
const asset = JSON.parse(read("vicuna-plugin.json")).mcpServers[0].binaries[platform + "-" + arch];
test("live panel and stdio MCP share countdowns, settings and stopwatch controls", {
  skip: !asset || !fs.existsSync(path.join(root, asset)) ? "Build the native MCP with ./build.sh first" : false,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pomodoro-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "bin"));
  const exe = path.join(dir, "bin", asset);
  fs.copyFileSync(path.join(root, asset), exe);
  const data = path.join(dir, "data.json");
  const h = createHarness({ nowMs: Date.now() });
  await h.flush();
  function rpc(method, params) {
    const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n";
    return JSON.parse(execFileSync(exe, [], { input, encoding: "utf8" })).result;
  }
  assert.equal(rpc("initialize", {}).serverInfo.name, "pomodoro-timer");
  assert.equal(rpc("tools/list", {}).tools.length, 5);
  async function call(name, args = {}, invalid = false) {
    fs.writeFileSync(data, JSON.stringify(Object.fromEntries(h.storage)));
    const reply = rpc("tools/call", { name, arguments: args });
    assert.equal(reply.isError, invalid, reply.content[0].text);
    if (invalid) return;
    for (const [key, value] of Object.entries(JSON.parse(fs.readFileSync(data)))) h.storage.set(key, value);
    h.advanceMs(Math.max(0, Date.now() - h.getNow()));
    await h.flush();
    return JSON.parse(reply.content[0].text);
  }
  h.byId.startPauseBtn.click();
  assert.equal((await call("timer_status")).running, true);
  await call("timer_set", { mode: "long_break", seconds: 4001, start: true });
  assert.equal(h.docEl.dataset.mode, "long");
  assert.equal(h.byId.clock.textContent, "66:41");
  assert.equal(h.byId.startPauseBtn.textContent, "PAUSE");
  await call("timer_control", { action: "pause" });
  assert.equal(h.byId.startPauseBtn.textContent, "START");
  await call("timer_control", { action: "reset" });
  assert.equal(h.byId.clock.textContent, "15:00");
  await call("timer_set", { mode: "short_break" });
  assert.equal(h.byId.clock.textContent, "05:00");
  await call("timer_control", { action: "skip" });
  await call("timer_settings", { pomodoroMin: 40, chimeEnabled: false });
  assert.equal(h.byId.clock.textContent, "40:00");
  assert.equal(h.byId.inChime.checked, false);
  await call("timer_set", { mode: "stopwatch", start: true });
  h.advanceMs(3200);
  h.byId.startPauseBtn.click();
  assert.ok((await call("timer_status")).elapsedSeconds >= 2);
  await call("timer_control", { action: "skip" }, true);
  await call("timer_settings", { longBreakInterval: 0 }, true);
  await call("timer_set", { mode: "stopwatch", seconds: 5 }, true);
  await call("timer_set", { mode: "pomodoro", seconds: 20 });
  assert.equal(h.byId.clock.textContent, "00:20");
  h.byId.resetBtn.click();
  assert.equal((await call("timer_status")).remainingSeconds, 2400);
});

test("an expiring panel countdown cannot overwrite an incoming MCP timer", async () => {
  const h = createHarness();
  await h.flush();
  h.byId.startPauseBtn.click();
  h.storage.set("state", {
    mode: "long", remainingSec: 90, durationSec: 90, running: false, revision: "mcp-2",
  });
  h.advanceMs(1500000);
  await h.flush();
  assert.equal(h.docEl.dataset.mode, "long");
  assert.equal(h.byId.clock.textContent, "01:30");
  assert.equal(h.storage.get("state").revision, "mcp-2");
});

test("remote panel opens the client URL and retries blocked popups without starting a second share", async () => {
  const h = createHarness();
  await h.flush();
  h.byId.browserBtn.click();
  await h.flush();
  assert.match(h.byId.browserNote.textContent, /blocked/);
  h.byId.browserBtn.click();
  await h.flush();
  assert.deepEqual(h.sentMessages.filter(m => m.method === "action").map(m => m.params.action), ["browser"]);
  assert.equal(h.sentMessages.filter(m => m.method === "open" && m.params.url === "https://timer.example/secret/").length, 2);
});

test("private timer page and panel control one timer", {
  skip: !asset || !fs.existsSync(path.join(root, asset)), timeout: 15000,
}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pomodoro-page-"));
  fs.mkdirSync(path.join(dir, "bin"));
  const exe = path.join(dir, "bin", asset);
  fs.copyFileSync(path.join(root, asset), exe);
  const child = spawn(exe, []);
  t.after(() => {
    child.stdin.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function launch() {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "timer_browser", arguments: { local: true } } }) + "\n");
    const { result } = JSON.parse((await lines.next()).value);
    assert.equal(result.isError, false, result.content[0].text);
    return JSON.parse(result.content[0].text).url;
  }
  const url = await launch();
  assert.equal(await launch(), url);
  assert.equal((await fetch(new URL("/", url))).status, 404);
  assert.equal((await fetch(url + "timer", { method: "POST" })).status, 404);
  const html = await (await fetch(url)).text();
  new vm.Script(extractInlineScript(html));
  async function api(body) {
    const res = await fetch(url + "timer", { method: "POST", headers: { "X-Pomodoro": "1" }, body: JSON.stringify(body) });
    assert.equal(res.status, 200);
    return res.json();
  }
  const h = createHarness({ nowMs: Date.now() });
  await h.flush();
  const file = path.join(dir, "data.json");
  h.modeBtns[1].click();
  await h.flush();
  fs.writeFileSync(file, JSON.stringify(Object.fromEntries(h.storage)));
  assert.equal((await api({})).mode, "short_break");
  assert.equal((await api({ action: "start" })).running, true);
  assert.equal((await api({ action: "pause" })).running, false);
  assert.equal((await api({ mode: "stopwatch" })).elapsedSeconds, 0);
  await api({ action: "start" });
  for (const [k,v] of Object.entries(JSON.parse(fs.readFileSync(file)))) h.storage.set(k,v);
  h.advanceMs(3000);
  await h.flush();
  assert.match(h.titleHistory.at(-1), /Stopwatch/);
  assert.equal((await api({ action: "reset" })).elapsedSeconds, 0);
});

test("Tailscale launch skips occupied ports and returns a private HTTPS link", {
  skip: platform === "windows" || !asset || !fs.existsSync(path.join(root, asset)), timeout: 15000,
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pomodoro-serve-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "bin"));
  const exe = path.join(dir, "bin", asset);
  fs.copyFileSync(path.join(root, asset), exe);
  fs.writeFileSync(path.join(dir, "tailscale"), `#!/bin/sh
case "$1" in --socket=*) shift;; esac
case "$*" in
  "serve status --json") echo '{"TCP":{"17431":{"HTTPS":true}}}' ;;
  "serve --https=17432 http://127.0.0.1:"*) echo 'https://host.example.ts.net:17432/'; exec sleep 15 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "timer_browser", arguments: {} } }) + "\n";
  const { result } = JSON.parse(execFileSync(exe, [], { input, encoding: "utf8",
    env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH } }));
  assert.equal(result.isError, false, result.content[0].text);
  assert.match(JSON.parse(result.content[0].text).url, /^https:\/\/host\.example\.ts\.net:17432\/[a-f0-9]{48}\/$/);
});
