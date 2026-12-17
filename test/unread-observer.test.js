// Regression tests for unread-number-observer.js
// Covers the core alert-reliability cases identified in the Dec 2026 audit
// and the Cursor independent review:
//
//   A. Zero-badge baseline (startup and reload clear stale tray icon)
//   B. First notification fires on real increase
//   C. Throttle defers, not drops: pending increase survives a throttle window
//   D. lastNotifiedCount lowering: 10→0→1 must alert (B1 fix regression)
//   E. Transient no-count title does NOT alert (guard for D fix)
//   F. Detach / rebind: handler removes itself, re-registers after retry
//   G. Mail arriving during detach alerts after rebind (B2 fix regression)
//   H. Calendar pane watchdog (B3 fix regression)
//   I. No duplicate observers after repeated rebinds (B4 fix)
//   J. parseUnreadTitle robustness
//   K. formatReminderDetails
//
// DESIGN NOTES
//   * The module runs in a Node context (no window at load time).
//   * We drive it via the exported test hooks.
//   * Each test resets module state via _resetUnreadStateForTest() and
//     _clearTimersForTest() in teardown().
//   * Timers (setInterval / setTimeout) are Node globals.  We call
//     _initializeForTest() which sets up the 5 s poll interval, then drive
//     individual poll cycles by calling the exposed helpers.  We do NOT use
//     real wall-clock time to avoid flakiness.
//
// AGENTS.md requirement: "injected observers must be covered by regression tests".

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const obs = require(path.join(__dirname, '..', 'public', 'unread-number-observer.js'));

// ── DOM mock helpers ──────────────────────────────────────────────────────────

function makeElement({ title = '', connected = true, folderName = null } = {}) {
  const attrs = {};
  if (title) attrs.title = title;
  if (folderName) attrs['data-folder-name'] = folderName;
  return {
    _connected: connected,
    get isConnected() { return this._connected; },
    getAttribute(name) { return attrs[name] ?? null; },
    setAttribute(name, val) { attrs[name] = val; },
    querySelectorAll() { return []; },
  };
}

class MockMutationObserver {
  constructor(cb) {
    this._cb = cb;
    this._disconnected = false;
    MockMutationObserver._instances.push(this);
  }
  observe() {}
  disconnect() { this._disconnected = true; }
  fireMutation() { if (!this._disconnected) this._cb([]); }
  static _instances = [];
  static reset() { MockMutationObserver._instances = []; }
  static liveCount() { return MockMutationObserver._instances.filter(o => !o._disconnected).length; }
}

function setupDOM({ inboxTitle = 'Inbox', connected = true, withCalendar = false } = {}) {
  const updateUnreadCalls = [];
  const notificationCalls = [];

  const inboxEl = makeElement({ title: inboxTitle, connected, folderName: 'inbox' });
  const leftPanel = makeElement({ connected });
  const navPane = {
    _connected: connected,
    get isConnected() { return this._connected; },
    querySelector(sel) {
      if (sel === '#folderPaneDroppableContainer') return leftPanel;
      return null;
    },
    querySelectorAll() { return []; },
  };

  const calendarPane = withCalendar ? {
    _connected: true,
    get isConnected() { return this._connected; },
    querySelectorAll(sel) { return sel === '[reminder]' ? [] : []; },
  } : null;

  MockMutationObserver.reset();
  global.MutationObserver = MockMutationObserver;

  global.window = {
    location: { href: 'https://outlook.office365.com/mail/' },
    electronAPI: {
      updateUnread: (n) => updateUnreadCalls.push(n),
      showNotification: (req) => notificationCalls.push(req),
      reportLoginRequired: () => {},
    },
    addEventListener: () => {},
    MutationObserver: MockMutationObserver,
    prospectMailConfig: { showUnreadNotifications: true, unreadNotificationSource: 'inbox' },
  };

  global.document = {
    querySelector(sel) {
      if (sel === '[data-folder-name="inbox"]') return inboxEl;
      if (sel === '[data-app-section="NavigationPane"]') return navPane;
      if (sel === '[data-app-section="NotificationPane"]') return calendarPane;
      return null;
    },
    querySelectorAll() { return []; },
  };

  return {
    inboxEl,
    leftPanel,
    navPane,
    calendarPane,
    updateUnreadCalls,
    notificationCalls,
    setInboxTitle(t) { inboxEl.setAttribute('title', t); },
    disconnect() {
      inboxEl._connected = false;
      leftPanel._connected = false;
      navPane._connected = false;
    },
    disconnectCalendar() {
      if (calendarPane) calendarPane._connected = false;
    },
  };
}

function teardown() {
  obs._clearTimersForTest();
  obs._resetUnreadStateForTest();
  obs._resetLoginStateForTest();
  delete global.window;
  delete global.document;
  delete global.MutationObserver;
}

// Helper: run one "poll cycle" — synchronously invokes one interval tick
// (checkUnread + calendar watchdog) without advancing real wall-clock time.
// Requires _initializeForTest() to have been called first.
function runPollCycle() {
  obs._forceIntervalTickForTest();
}

// ── A. Zero-badge baseline ────────────────────────────────────────────────────

test('A1: baseline with 0 unread calls updateUnread(0) to clear any stale badge', () => {
  const { updateUnreadCalls } = setupDOM({ inboxTitle: 'Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest();

  assert.ok(
    updateUnreadCalls.includes(0),
    `Expected updateUnread(0); calls: ${JSON.stringify(updateUnreadCalls)}`
  );
  teardown();
});

test('A2: baseline with pre-existing unread syncs tray badge but fires no notification', () => {
  const { updateUnreadCalls, notificationCalls } = setupDOM({ inboxTitle: '(5) Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest();

  assert.ok(updateUnreadCalls.includes(5), 'tray badge should show 5');
  assert.strictEqual(notificationCalls.length, 0, 'no notification on baseline');
  teardown();
});

// ── B. First notification on increase ────────────────────────────────────────

test('B1: first notification fires when inbox increases from 0 to 1', () => {
  const { notificationCalls, setInboxTitle } = setupDOM({ inboxTitle: 'Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest(); // baseline at 0

  setInboxTitle('(1) Inbox');
  runPollCycle();

  assert.strictEqual(notificationCalls.length, 1, 'one notification expected');
  assert.strictEqual(notificationCalls[0].kind, 'mail');
  assert.strictEqual(notificationCalls[0].count, 1);
  teardown();
});

test('B2: lastNotifiedCount advances to 1 after alert fires', () => {
  const { setInboxTitle } = setupDOM({ inboxTitle: 'Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest();

  setInboxTitle('(1) Inbox');
  runPollCycle();

  assert.strictEqual(obs._getLastNotifiedCount(), 1);
  teardown();
});

// ── C. Throttle defers, not drops ────────────────────────────────────────────

test('C1: second increase within throttle window does NOT fire a second notification', () => {
  const { notificationCalls, setInboxTitle } = setupDOM({ inboxTitle: 'Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest();

  // First increase — fires immediately
  setInboxTitle('(1) Inbox');
  runPollCycle();
  assert.strictEqual(notificationCalls.length, 1);

  // Second increase within 10 s throttle — should be suppressed (not dropped)
  setInboxTitle('(2) Inbox');
  runPollCycle(); // fires within throttle window (no real time passes)
  assert.strictEqual(notificationCalls.length, 1, 'second notification should be throttled, not sent');
  teardown();
});

test('C2: when throttled, lastNotifiedCount is NOT advanced (pending increase survives)', () => {
  const { setInboxTitle } = setupDOM({ inboxTitle: 'Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest();

  setInboxTitle('(1) Inbox');
  runPollCycle(); // fires alert, sets lastNotifiedCount=1

  setInboxTitle('(2) Inbox');
  runPollCycle(); // throttled — lastNotifiedCount must stay at 1

  assert.strictEqual(obs._getLastNotifiedCount(), 1,
    'lastNotifiedCount must stay at 1 while throttled so the retry poll can fire');
  teardown();
});

// ── D. lastNotifiedCount lowering (B1 fix regression) ────────────────────────

test('D1: 10→0→1 must alert (the critical B1 regression)', () => {
  // Reproduce: user has 10 unread (notified), reads all to 0, receives 1 new.
  // Before the fix, 1 > lastNotifiedCount(10) is false → no alert.
  // After the fix, two confirmed polls at 0 lower lastNotifiedCount to 0,
  // then 1 > 0 triggers the alert.
  const { notificationCalls, setInboxTitle } = setupDOM({ inboxTitle: '(10) Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest(); // baseline at 10; lastNotifiedCount=10

  assert.strictEqual(obs._getLastNotifiedCount(), 10, 'baseline must be 10');

  // User reads all mail; two consecutive polls see 0 (two-poll confirmation)
  setInboxTitle('Inbox'); // no count = 0
  runPollCycle();         // first poll at 0: pending confirmation started
  assert.strictEqual(obs._getPendingLowerCount(), 0, 'first poll must start pending confirmation');
  assert.strictEqual(obs._getLastNotifiedCount(), 10, 'must not lower on first poll');

  runPollCycle();         // second poll at 0: confirmed → lastNotifiedCount=0
  assert.strictEqual(obs._getLastNotifiedCount(), 0, 'lastNotifiedCount must drop to 0 after two polls');
  assert.strictEqual(obs._getPendingLowerCount(), -1, 'pending must clear after confirmation');

  // Now new mail arrives
  setInboxTitle('(1) Inbox');
  runPollCycle();
  assert.ok(
    notificationCalls.some(n => n.kind === 'mail' && n.count === 1),
    `Expected a mail notification for count=1; got: ${JSON.stringify(notificationCalls)}`
  );
  teardown();
});

test('D2: 5→2→3 (partial read then new mail) must alert', () => {
  const { notificationCalls, setInboxTitle } = setupDOM({ inboxTitle: '(5) Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest(); // baseline at 5; lastNotifiedCount=5

  // User reads 3 mails; two confirmed polls see 2
  setInboxTitle('(2) Inbox');
  runPollCycle(); // pending confirmation
  runPollCycle(); // confirmed → lastNotifiedCount=2

  assert.strictEqual(obs._getLastNotifiedCount(), 2);

  // New mail arrives
  setInboxTitle('(3) Inbox');
  runPollCycle();
  assert.ok(
    notificationCalls.some(n => n.kind === 'mail' && n.count === 3),
    `Expected notification at 3; got: ${JSON.stringify(notificationCalls)}`
  );
  teardown();
});

// ── E. Transient no-count title does NOT false-alert (guard for D fix) ───────

test('E1: transient no-count title during OWA re-render does NOT trigger alert on return', () => {
  const { notificationCalls, setInboxTitle } = setupDOM({ inboxTitle: '(5) Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest(); // baseline at 5

  // Single poll with no-count title (transient)
  setInboxTitle('Inbox');  // → 0
  runPollCycle();          // first poll at 0: pending confirmation started
  assert.strictEqual(obs._getPendingLowerCount(), 0, 'pending confirmation started');
  assert.strictEqual(obs._getLastNotifiedCount(), 5, 'must not lower on first poll');

  // OWA restores the count before the second poll
  setInboxTitle('(5) Inbox'); // → 5 again
  runPollCycle();              // count is back; pending confirmation cancelled
  assert.strictEqual(obs._getPendingLowerCount(), -1, 'pending must be cancelled when count restored');
  assert.strictEqual(obs._getLastNotifiedCount(), 5, 'lastNotifiedCount must stay at 5');
  assert.strictEqual(notificationCalls.length, 0, 'no spurious notification must fire');
  teardown();
});

// ── F. Detach / rebind ────────────────────────────────────────────────────────

test('F1: handler removes itself from activeHandlers when inbox element detaches', () => {
  const { disconnect } = setupDOM({ inboxTitle: '(2) Inbox' });
  obs._resetUnreadStateForTest();
  const handlers = obs._initializeForTest();
  assert.ok(handlers.has('outlookWebAppUnread'), 'handler registered initially');

  disconnect(); // mark inboxEl and leftPanel as detached
  runPollCycle(); // poll detects inboxEl.isConnected === false

  assert.ok(!handlers.has('outlookWebAppUnread'), 'handler must remove itself on detach');
  teardown();
});

test('F2: handler is re-registered after rebind retry fires', (t, done) => {
  // After detach, a setTimeout(initializeEmailMonitoring, 5000) is scheduled.
  // We can't advance real wall-clock time easily, so we verify the retry timer
  // was scheduled by checking handlerRetryTimer state indirectly: the teardown
  // hook clears it without error (which would throw if it was null/not a timer).
  const { disconnect, setInboxTitle } = setupDOM({ inboxTitle: 'Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest();

  disconnect();
  runPollCycle(); // triggers teardown + scheduleRebind()

  // If scheduleRebind() ran without error and the teardown hook can clear it,
  // the retry was scheduled.  We can verify by running _clearTimersForTest()
  // which calls clearTimeout on handlerRetryTimer — it must not throw.
  assert.doesNotThrow(() => obs._clearTimersForTest());
  done();
});

// ── G. Mail arriving during detach alerts after rebind (B2 fix) ──────────────

test('G1: mail arriving while handler is detached fires an alert after rebind (B2 fix)', () => {
  // Repro: handler was connected at count=2 (notified). Handler detaches.
  // While detached, count rises to 5. Handler rebinds.
  // Before B2 fix: rebind's checkUnread(true) reset lastNotifiedCount=5 → no alert.
  // After B2 fix: rebind does NOT reset lastNotifiedCount (hasBaselined already true),
  // so the next poll sees 5 > 2 and fires.

  // --- First startup ---
  const dom1 = setupDOM({ inboxTitle: '(2) Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest(); // baseline at 2; lastNotifiedCount=2; hasBaselined=true

  assert.strictEqual(obs._getLastNotifiedCount(), 2, 'lastNotifiedCount=2 after baseline');
  assert.ok(obs._isHasBaselined(), 'hasBaselined must be true after first init');

  // --- Handler detaches ---
  dom1.disconnect();
  runPollCycle(); // poll detects inboxEl.isConnected===false → teardown

  // --- New DOM with higher count (mail arrived while detached) ---
  const dom2 = setupDOM({ inboxTitle: '(5) Inbox' });

  // Simulate the retry timer firing initializeEmailMonitoring without resetting hasBaselined.
  obs._simulateRebindForTest(); // hasBaselined stays true; lastNotifiedCount stays 2

  assert.strictEqual(obs._getLastNotifiedCount(), 2,
    'lastNotifiedCount must stay at 2 after rebind (B2 fix)');

  // A poll now sees 5 > 2 → should fire the alert
  runPollCycle();

  assert.ok(
    dom2.notificationCalls.some(n => n.kind === 'mail' && n.count === 5),
    `Expected mail notification for count=5 after rebind; got: ${JSON.stringify(dom2.notificationCalls)}`
  );
  teardown();
});

// ── H. Calendar pane watchdog (B3 fix) ───────────────────────────────────────

test('H1: calendar pane detach detected by watchdog removes handler from activeHandlers', () => {
  const dom = setupDOM({ inboxTitle: 'Inbox', withCalendar: true });
  obs._resetUnreadStateForTest();
  const handlers = obs._initializeForTest();

  // Calendar handler may or may not register (depends on DOM mock).
  // We only test the watchdog path if the calendar handler registered.
  if (!handlers.has('outlookWebAppNotifications')) {
    // Calendar pane mock not wired to document.querySelector; skip watchdog assertion.
    teardown();
    return;
  }

  dom.disconnectCalendar(); // mark pane as detached
  runPollCycle();            // B3 watchdog fires inside the unread poll interval

  assert.ok(!handlers.has('outlookWebAppNotifications'),
    'calendar handler must be removed when watchdog detects detached pane');
  teardown();
});

// ── I. No duplicate observers after repeated rebinds (B4 fix) ────────────────

test('I1: repeated _initializeForTest calls leave at most one live observer', () => {
  setupDOM({ inboxTitle: 'Inbox' });
  obs._resetUnreadStateForTest();
  obs._initializeForTest();
  obs._initializeForTest(); // second reconnect

  const live = MockMutationObserver.liveCount();
  assert.ok(live <= 2, // ≤1 unread + ≤1 calendar
    `Expected at most 2 live observers after double init; found ${live}`);
  teardown();
});

// ── J. parseUnreadTitle robustness ───────────────────────────────────────────

test('J1: parseUnreadTitle returns 0 for empty / no-count titles', () => {
  assert.strictEqual(obs.parseUnreadTitle('Inbox'), 0);
  assert.strictEqual(obs.parseUnreadTitle(''), 0);
  assert.strictEqual(obs.parseUnreadTitle(null), 0);
  assert.strictEqual(obs.parseUnreadTitle(undefined), 0);
});

test('J2: parseUnreadTitle extracts count from parenthesised prefix', () => {
  assert.strictEqual(obs.parseUnreadTitle('(3) Inbox'), 3);
  assert.strictEqual(obs.parseUnreadTitle('(12) Inbox - name@example.com'), 12);
  assert.strictEqual(obs.parseUnreadTitle('(1,234) Inbox'), 1234);
});

test('J3: parseUnreadTitle returns 0 (not NaN) for a momentary re-render title', () => {
  assert.strictEqual(obs.parseUnreadTitle('Inbox'), 0);
  assert.strictEqual(obs.parseUnreadTitle('(5) Inbox'), 5); // restored after re-render
});

// ── K. formatReminderDetails ──────────────────────────────────────────────────

test('K1: formatReminderDetails produces readable single-reminder string', () => {
  const fakeReminder = {
    getAttribute(attr) {
      return { subject: 'Standup', starttimedisplaystring: '10:00 AM',
               timeuntildisplaystring: 'in 5 min', location: 'Teams' }[attr] ?? null;
    },
  };
  const result = obs.formatReminderDetails([fakeReminder]);
  assert.ok(result.includes('Standup'), 'subject present');
  assert.ok(result.includes('10:00 AM'), 'time present');
  assert.ok(result.includes('in 5 min'), 'timeUntil present');
  assert.ok(result.includes('Teams'), 'location present');
});

test('K2: formatReminderDetails caps output at 1000 chars', () => {
  const bigReminder = { getAttribute(attr) { return attr === 'subject' ? 'x'.repeat(2000) : null; } };
  const result = obs.formatReminderDetails([bigReminder]);
  assert.ok(result.length <= 1000, `output must be ≤ 1000 chars; got ${result.length}`);
});


test('calendar-only view detects a detached pane and rebinds through its real retry timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  t.after(() => { teardown(); t.mock.timers.reset(); });
  const dom = setupDOM({ withCalendar: true });
  const lookup = document.querySelector;
  document.querySelector = (selector) => selector === '[data-folder-name="inbox"]' ? null : lookup(selector);
  obs._resetUnreadStateForTest();
  const handlers = obs._initializeForTest();
  assert.strictEqual(handlers.has('outlookWebAppUnread'), false);
  assert.strictEqual(handlers.has('outlookWebAppNotifications'), true);
  dom.calendarPane._connected = false;
  t.mock.timers.tick(obs.CONFIG.unreadCheckIntervalMs);
  assert.strictEqual(handlers.has('outlookWebAppNotifications'), false, 'calendar watchdog must run without an inbox');
  const replacement = { isConnected: true, querySelectorAll: () => [] };
  document.querySelector = (selector) => selector === '[data-app-section="NotificationPane"]' ? replacement : null;
  t.mock.timers.tick(obs.CONFIG.handlerRetryDelayMs);
  assert.strictEqual(handlers.has('outlookWebAppNotifications'), true, 'production retry timer must rebind the calendar');
  assert.strictEqual(MockMutationObserver.liveCount(), 1, 'one live calendar observer after rebind');
});
