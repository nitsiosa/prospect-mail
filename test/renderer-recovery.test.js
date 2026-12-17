"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../src/controller/mail-window-controller.js"), "utf8");
const start = source.indexOf("  handleRendererGone(details) {");
const end = source.indexOf("  addUnreadNumberObserver()", start);
assert.ok(start >= 0 && end > start);
const constants = ["APP_NAME", "RENDERER_CRASH_MAX_RECOVERIES", "RENDERER_CRASH_WINDOW_MS"]
  .map((name) => source.match(new RegExp("const " + name + " = [^;]+;"))[0]).join("\n");
function fixture({ focused = false, auth = false } = {}) {
  const notifications = [];
  let reloads = 0;
  let now = 100000;
  const methods = vm.runInNewContext(constants + "\n({" + source.slice(start, end) + "})", {
    console: { warn() {}, log() {}, error() {} }, Date: { now: () => now },
    isAuthenticationUrl: () => auth,
  });
  const controller = {
    win: { isDestroyed: () => false, isFocused: () => focused, webContents: { getURL: () => "https://outlook.cloud.microsoft/mail/" } },
    rendererCrashCount: 0, lastRendererCrashAt: 0, networkRecoveryPending: true,
    showAppNotification: (title, body) => notifications.push({ title, body }),
    reloadWindowSilently: () => { reloads++; },
  };
  return { controller, notifications, reloads: () => reloads,
    crash: (reason = "crashed") => methods.handleRendererGone.call(controller, { reason }),
    advance: (ms) => { now += ms; }, setFocused: (value) => { focused = value; } };
}
test("background renderer loss clears network latch and reloads", () => {
  const f = fixture(); f.crash(); assert.equal(f.reloads(), 1); assert.equal(f.controller.networkRecoveryPending, false);
});
test("focused crash gives actionable Reload instructions, without consuming auto-recovery budget", () => {
  const f = fixture({ focused: true }); f.crash(); f.crash();
  assert.equal(f.reloads(), 0); assert.match(f.notifications[0].body, /Reload from the tray menu/);
  assert.equal(f.controller.rendererCrashCount, 0);
  f.setFocused(false); f.crash(); assert.equal(f.reloads(), 1);
});
test("auth crash waits for the user and names the Reload action", () => {
  const f = fixture({ auth: true }); f.crash(); assert.equal(f.reloads(), 0);
  assert.match(f.notifications[0].body, /Reload from the tray menu/);
});
test("clean renderer exit does not recover", () => { const f = fixture(); f.crash("clean-exit"); assert.equal(f.reloads(), 0); });
test("crash loop stops after two automatic reloads and names Quit", () => {
  const f = fixture(); f.crash(); f.advance(1000); f.crash(); f.advance(1000); f.crash();
  assert.equal(f.reloads(), 2); assert.match(f.notifications[0].body, /Quit from the tray menu/);
});
