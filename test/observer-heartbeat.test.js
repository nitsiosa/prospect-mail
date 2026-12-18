const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const listeners = [];
const ipcMain = {
  on: (channel) => listeners.push(channel),
  removeListener: () => {},
};
let timeoutMs = 0;
const settingsStub = { get: () => timeoutMs };

const originalLoad = Module._load;
let armObserverHeartbeat;

before(() => {
  Module._load = function (request, ...rest) {
    if (request === "electron") return { ipcMain };
    if (request === "../settings") return settingsStub;
    return originalLoad.call(this, request, ...rest);
  };
  ({ armObserverHeartbeat } = require("../src/controller/observer-heartbeat"));
});

after(() => {
  Module._load = originalLoad;
});

const fakeWin = () => ({
  webContents: { id: 1, on: () => {} },
  once: () => {},
});

test("timeout 0 disables the watchdog and returns a no-op dispose", () => {
  timeoutMs = 0;
  listeners.length = 0;
  const dispose = armObserverHeartbeat(fakeWin());
  assert.equal(typeof dispose, "function");
  assert.doesNotThrow(() => dispose());
  assert.deepEqual(listeners, []);
});

test("non-zero timeout registers the heartbeat listener", () => {
  timeoutMs = 90000;
  const dispose = armObserverHeartbeat(fakeWin());
  assert.deepEqual(listeners, ["observer-heartbeat"]);
  dispose();
});
