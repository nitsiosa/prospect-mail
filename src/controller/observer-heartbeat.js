const { ipcMain } = require("electron");

const DEFAULT_TIMEOUT_MS = 90000;
const WATCHDOG_INTERVAL_MS = 30000;

function readTimeoutMs() {
  // Lazy require: avoids a circular import and reads settings at arm time.
  const value = require("../settings").get("observerHeartbeatTimeoutMs");
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_TIMEOUT_MS;
}

function armObserverHeartbeat(win) {
  const timeoutMs = readTimeoutMs();
  if (timeoutMs === 0) return () => {};
  const wc = win.webContents;
  let lastHeartbeatTs = 0;
  let warned = false;
  let timer = null;

  const onHeartbeat = (event) => {
    if (event.sender.id !== wc.id) return;
    lastHeartbeatTs = Date.now();
    warned = false;
  };
  const check = () => {
    if (!warned && lastHeartbeatTs !== 0 && Date.now() - lastHeartbeatTs > timeoutMs) {
      warned = true;
      console.warn("[observer-heartbeat] missing");
    }
  };
  const onDomReady = () => { if (!timer) timer = setInterval(check, WATCHDOG_INTERVAL_MS); };
  const dispose = () => {
    ipcMain.removeListener("observer-heartbeat", onHeartbeat);
    if (timer) { clearInterval(timer); timer = null; }
  };
  ipcMain.on("observer-heartbeat", onHeartbeat);
  wc.on("dom-ready", onDomReady);
  win.once("closed", dispose);
  return dispose;
}

module.exports = { armObserverHeartbeat };
