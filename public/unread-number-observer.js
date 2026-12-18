// Configuration constants
const CONFIG = {
  // Anti-spam throttle times
  unreadEmailThrottleMs: 10000,   // 10 seconds between unread email notifications
  calendarReminderThrottleMs: 10000, // 10 seconds between calendar notifications

  // Debounce and polling intervals
  mutationDebounceMs: 1000,          // 1 second debounce for mutation observers
  unreadCheckIntervalMs: 5000,       // 5 seconds between periodic unread checks

  // Retry delays
  handlerRetryDelayMs: 5000,         // 5 seconds before retrying failed handlers

  // Session-expiry / sign-in detection (see the detection block below)
  authNeededWindowMs: 20000, // window over which repeated AuthNeeded errors are counted
  authNeededMinHits: 2,      // AuthNeeded rejections within the window before we notify
  loginPageConfirmMs: 8000,  // a sign-in URL must persist this long to count (ignores SSO bounces)
};

let unreadCheckTimer;
let calendarWatchdogTimer = null;
let _currentCalendarTick = null;
let lastUnreadNotificationTime;
let lastCalendarNotificationTime;
let lastUnreadCount = 0;           // last value pushed to the tray badge
let lastNotifiedCount = 0;         // last value for which a notification fired (separate from tray)
let lastReminderCount = 0;         // last reminder count for which calendar state was recorded
let handlerRetryTimer;
let loginCheckStarted = false;
const activeHandlers = new Set();

// B1: Two-poll confirmation for lastNotifiedCount lowering.
// A transient OWA title re-render can briefly return 0 (no count in title).
// We only lower lastNotifiedCount after seeing the same lower value on two
// consecutive polls so a single transient zero does not false-lower the baseline.
let pendingLowerCount = -1;

// B2: First-start vs rebind distinction.
// On first start (hasBaselined === false), the baseline call sets lastNotifiedCount
// to suppress startup spam.  On rebind (hasBaselined already true), the baseline
// call must NOT reset lastNotifiedCount so mail arriving while detached still fires.
let hasBaselined = false;

// B3/B4: Module-level observer and pane refs for watchdog and proper teardown.
// Without these the old MutationObserver stays connected to the detached subtree,
// debounce timers can fire against stale elements, and duplicate observers accumulate.
let unreadObserver = null;         // MutationObserver for the inbox left-panel
let calendarObserver = null;       // MutationObserver for the notification pane
let notificationPaneRef = null;    // live ref for the calendar watchdog poll

// Stored interval callback — set when setInterval fires, exposed for direct
// test invocation (avoids having to advance real wall-clock time in unit tests).
let _currentIntervalTick = null;

// Send only a narrow notification request. The main process validates it and
// supplies the title/body so web content cannot forge arbitrary notifications.
const showNotification = (request) => {
  window.electronAPI.showNotification(request);
};

// Observer liveness heartbeat (H-04): hard-coded defaults, no-op without preload.
const HEARTBEAT_INTERVAL_MS = 30000;
// Main pushes observerHeartbeatIntervalMs via window.prospectMailConfig (no new IPC).
const heartbeatIntervalMs = () => {
  const v = window.prospectMailConfig?.observerHeartbeatIntervalMs;
  return Number.isFinite(v) && v >= 0 ? v : HEARTBEAT_INTERVAL_MS;
};
let heartbeatTimer = null;
const sendHeartbeat = () => {
  if (typeof window.electronAPI?.observerHeartbeat === 'function') {
    window.electronAPI.observerHeartbeat({ unreadCount: lastUnreadCount });
  }
};

// ── Session-expiry / sign-in detection ─────────────────────────────────────
// Outlook Web never surfaces MSAL's `interaction_required`. Instead its data
// layer rejects failed calls with "<operation> failed: AuthNeeded" while the
// session is expired (the red "Your session has expired" banner, with the mail
// UI still fully rendered). That `AuthNeeded` token is our language-independent
// signal. The other case is a hard redirect to a Microsoft sign-in page.
//
// Neither auto-reloads: silent SSO has already failed, so only an interactive
// sign-in recovers, and a blind reload would loop or wipe a half-entered login.
// We just notify the main process, which can warn a tray/minimized user. A
// stuck/blank page from a dropped connection is handled separately, in the main
// process, via `did-fail-load` (a real network error, not a login problem).
let loginRequiredReported = false;

const LOGIN_URL_PATTERNS = [
  'login.microsoftonline.com',
  'login.live.com',
  'login.microsoft.com',
];

const isOnLoginPageUrl = (href) => {
  if (typeof href !== "string" || !href) return false;
  try {
    const url = new URL(href);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (url.port && url.port !== "443")
    ) {
      return false;
    }
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    return LOGIN_URL_PATTERNS.some(
      (host) => hostname === host || hostname.endsWith(`.${host}`)
    );
  } catch {
    return false;
  }
};

const isOnLoginPage = () => {
  try {
    return isOnLoginPageUrl(window.location.href);
  } catch {
    return false;
  }
};

// Pull a string message out of whatever a promise rejected with.
const rejectionMessage = (reason) => {
  if (!reason) return '';
  if (typeof reason === 'string') return reason;
  return reason.message || reason.errorMessage || String(reason);
};

// OWA marks an expired session by rejecting data calls with a "...: AuthNeeded"
// error. Match the whole token so an unrelated word can't false-match.
const isAuthNeededRejection = (reason) => /\bAuthNeeded\b/.test(rejectionMessage(reason));

const reportLoginRequired = (reason) => {
  if (loginRequiredReported) return;
  loginRequiredReported = true;
  window.electronAPI.reportLoginRequired(reason);
};

// Require a few AuthNeeded rejections within a short window before notifying: a
// single one can occur transiently during a normal token refresh, but a
// genuinely expired session keeps emitting them as OWA retries its data calls.
let authNeededHits = [];
const recordAuthNeeded = (now = Date.now()) => {
  authNeededHits = authNeededHits.filter((t) => now - t < CONFIG.authNeededWindowMs);
  authNeededHits.push(now);
  return authNeededHits.length >= CONFIG.authNeededMinHits;
};

const startLoginCheck = () => {
  // Genuine session expiry: OWA's data layer rejects with AuthNeeded.
  window.addEventListener('unhandledrejection', (event) => {
    if (isAuthNeededRejection(event.reason) && recordAuthNeeded()) {
      reportLoginRequired('session-expired');
    }
  });

  // Hard redirect to a Microsoft sign-in page. Confirm it persists so a brief
  // SSO bounce during initial load doesn't fire a false notification: if the
  // page navigates on to Outlook, this script's context is gone and the timer
  // never runs.
  if (isOnLoginPage()) {
    setTimeout(() => {
      if (isOnLoginPage()) reportLoginRequired('login-page');
    }, CONFIG.loginPageConfirmMs);
  }
};

// Outlook localizes the surrounding text, but the unread count remains the
// first number in parentheses in the folder title.
const parseUnreadTitle = (title) => {
  const match =
    typeof title === "string" ? title.match(/\(([\d\s.,]+)/) : null;
  if (!match) return 0;
  const digits = match[1].replace(/\D/g, "");
  return digits ? parseInt(digits, 10) : 0;
};

const formatReminderDetails = (reminderElements) => {
  const details = [];
  for (const reminder of reminderElements) {
    const subject = reminder.getAttribute("subject") || "Reminder";
    const timeDisplay =
      reminder.getAttribute("starttimedisplaystring") || "";
    const timeUntil =
      reminder.getAttribute("timeuntildisplaystring") || "";
    const location = reminder.getAttribute("location") || "";

    let line = subject;
    if (timeDisplay) line += ` at ${timeDisplay}`;
    if (timeUntil) line += ` (${timeUntil})`;
    if (location) line += ` - ${location}`;
    details.push(line);
  }
  return details.join("\n").slice(0, 1000);
};

// ── Teardown and rebind helpers ───────────────────────────────────────────────

// Disconnect the unread observer, cancel all debounce timers for the unread
// handler, clear the interval, and remove from activeHandlers.  Calling this
// before every rebind prevents duplicate observers and stale timer fires.
const teardownUnreadHandler = () => {
  if (unreadObserver) { unreadObserver.disconnect(); unreadObserver = null; }
  if (unreadCheckTimer) { clearInterval(unreadCheckTimer); unreadCheckTimer = null; }
  _currentIntervalTick = null;
  debounce.cancel('unread-mutation');
  activeHandlers.delete('outlookWebAppUnread');
  pendingLowerCount = -1;
};

// Disconnect the calendar observer and clean up its handler state.
const teardownCalendarHandler = () => {
  if (calendarObserver) { calendarObserver.disconnect(); calendarObserver = null; }
  notificationPaneRef = null;
  if (calendarWatchdogTimer) { clearInterval(calendarWatchdogTimer); calendarWatchdogTimer = null; }
  _currentCalendarTick = null;
  debounce.cancel('notification-mutation');
  activeHandlers.delete('outlookWebAppNotifications');
};

// Schedule a full re-init, cancelling any in-flight retry first.
const scheduleRebind = () => {
  if (handlerRetryTimer) clearTimeout(handlerRetryTimer);
  handlerRetryTimer = setTimeout(initializeEmailMonitoring, CONFIG.handlerRetryDelayMs);
};

const observeUnreadHandlers = {
  outlookWebAppUnread: () => {
    // Find inbox element by semantic attribute (more stable than CSS classes)
    const inboxElement = document.querySelector('[data-folder-name="inbox"]');

    if (!inboxElement) {
      console.log(`No inbox element found for unread monitoring`);
      return false;
    }

    // Resolve how many unread messages to report, per the user's setting:
    //   "inbox"     — the Inbox folder only (default, original behaviour)
    //   "favorites" — sum of unread across the pinned Favorites folders (#343)
    // Favorites live in one group anchored by the language-neutral internal id
    // "favoritesRoot"; each favourite folder is a treeitem below the level-1
    // "Favorites" header. Non-folder favourites (people, groups) have no
    // "(N unread)" tooltip and parse to 0, so they don't affect the sum.
    const getUnreadCount = () => {
      const source =
        (window.prospectMailConfig && window.prospectMailConfig.unreadNotificationSource) ||
        "inbox";

      if (source === "favorites") {
        const favorites = document.querySelectorAll(
          '[aria-labelledby="favoritesRoot"] [role="treeitem"]:not([aria-level="1"])'
        );
        let total = 0;
        favorites.forEach((el) => {
          total += parseUnreadTitle(el.getAttribute("title"));
        });
        return total;
      }

      return parseUnreadTitle(inboxElement.getAttribute("title"));
    };

    const checkUnread = (checkOnlyZeroUnread) => {
      // B4: Detect detached inbox node using isConnected.
      // isConnected returns false once the element is removed from the live document.
      // Poll-triggered detachment cannot be detected by the MutationObserver alone
      // (the observer fires on the leftPanel, but if the inbox element's parent is
      // replaced with no further mutation on the already-detached subtree, the
      // callback never fires).  The periodic poll here is the safety net.
      if (!inboxElement.isConnected) {
        console.log('[Harbour] Inbox element detached; clearing handler for rebind');
        teardownUnreadHandler();
        scheduleRebind();
        return;
      }

      const unread = getUnreadCount();

      console.log(`Found ${unread} unread message(s)`);

      // Tray badge: sync on change, or unconditionally on the baseline call so
      // any stale badge from before a reload is immediately corrected (even when
      // unread is 0 — previously a zero count after reload kept the old icon).
      if (unread !== lastUnreadCount || checkOnlyZeroUnread) {
        window.electronAPI.updateUnread(unread);
        lastUnreadCount = unread;
      }

      // B2: First-start baseline vs rebind.
      // On the VERY FIRST baseline call (hasBaselined === false), set lastNotifiedCount
      // to suppress startup spam for pre-existing unread mail.
      // On a REBIND baseline (hasBaselined already true), skip the reset so mail that
      // arrived while the handler was detached still fires a notification.
      if (checkOnlyZeroUnread && !hasBaselined) {
        lastNotifiedCount = unread;
        hasBaselined = true;
        return; // Nothing more to do on first start.
      }

      // B1: Lower lastNotifiedCount when the user has genuinely read mail.
      // Guard against transient no-count OWA titles (e.g. "Inbox" with no "(N)")
      // that parseUnreadTitle maps to 0.  Require the same lower value on two
      // consecutive polls before actually lowering, so a single-poll transient
      // does not falsely reset the baseline and suppress the next real alert.
      //
      // Limitation: when the net count is unchanged (read one, receive one) we
      // cannot distinguish new mail without a message-identity source.
      if (unread < lastNotifiedCount) {
        if (pendingLowerCount === unread) {
          // Confirmed on second consecutive poll — user has genuinely read mail.
          console.log(`[Harbour] Confirmed lower unread (${lastNotifiedCount}→${unread}); lowering lastNotifiedCount`);
          lastNotifiedCount = unread;
          pendingLowerCount = -1;
        } else {
          // First time seeing this lower value — wait for confirmation next poll.
          console.log(`[Harbour] Pending lower unread (${lastNotifiedCount}→${unread}); waiting for confirmation`);
          pendingLowerCount = unread;
        }
      } else {
        // Count is not lower (or went back up) — discard any pending confirmation.
        pendingLowerCount = -1;
      }

      // Show a notification only on a real increase compared to the last
      // notified count, and not during a baseline/rebind call.
      // Using lastNotifiedCount (not lastUnreadCount) is deliberate: when a
      // notification is throttled we do NOT advance lastNotifiedCount, so the
      // next periodic poll (5 s) will see the pending increase again and fire
      // once the throttle window has cleared — "deferred/grouped" rather than
      // dropped.
      if (unread > lastNotifiedCount && !checkOnlyZeroUnread) {
        const now = new Date();
        const timeSinceLastNotification = lastUnreadNotificationTime
          ? now - lastUnreadNotificationTime
          : Infinity;

        console.log('Unread notification check:', {
          unread,
          lastNotifiedCount,
          timeSinceLastNotification,
          willShow: timeSinceLastNotification > CONFIG.unreadEmailThrottleMs
        });

        if (!lastUnreadNotificationTime || timeSinceLastNotification > CONFIG.unreadEmailThrottleMs) {
          if (window.prospectMailConfig && window.prospectMailConfig.showUnreadNotifications === false) {
            console.log('Unread notification suppressed by user setting (showUnreadNotifications=false)');
            // Advance lastNotifiedCount so the same count does not re-alert if
            // the user later enables notifications mid-session.
            lastNotifiedCount = unread;
          } else {
            showNotification({ kind: "mail", count: unread });
            lastUnreadNotificationTime = now;
            lastNotifiedCount = unread;
          }
        } else {
          // Throttled: leave lastNotifiedCount unchanged so the increase is
          // retried on the next poll interval rather than silently dropped.
          console.log(`Unread notification throttled; pending increase will retry on next poll`);
        }
      }
    };

    // Find the navigation pane using semantic attribute (more stable than CSS classes)
    const navigationPane = document.querySelector('[data-app-section="NavigationPane"]');
    const leftPanel = navigationPane?.querySelector('#folderPaneDroppableContainer');

    if (!leftPanel) {
      console.log("Navigation panel not found for mutation observer");
      return false;
    }

    console.log("Successfully found inbox element and navigation panel");

    // B4: Tear down any previous observer before creating a new one, so that
    // reconnects after a detach never leave a duplicate observer running.
    teardownUnreadHandler();

    // Observe for DOM changes. If leftPanel is replaced (OWA SPA navigation),
    // detect it in the callback and schedule a full rebind rather than
    // continuing to observe a detached node.
    // NOTE: if the inbox element's parent is replaced without any further mutation
    // on the now-detached subtree, this callback may never fire.  The periodic
    // poll's isConnected check in checkUnread() is the safety net for that case.
    unreadObserver = new MutationObserver(() => {
      if (!leftPanel.isConnected) {
        console.log('[Harbour] Navigation panel detached (mutation); scheduling rebind');
        teardownUnreadHandler();
        scheduleRebind();
        return;
      }
      debounce(checkUnread, CONFIG.mutationDebounceMs, "unread-mutation");
    });
    unreadObserver.observe(leftPanel, {
      attributes: true,
      childList: true,
      subtree: true,
    });

    // Periodic safety net for changes the mutation observer might miss.
    // Runs a full check (checkOnlyZeroUnread=false) so it can also notify on a
    // real increase. Calendar has its own watchdog because the inbox may be
    // absent when Outlook is displaying a calendar view.
    _currentIntervalTick = () => checkUnread(false);
    unreadCheckTimer = setInterval(_currentIntervalTick, CONFIG.unreadCheckIntervalMs);

    // Establish the baseline without notifying about messages that predate app
    // startup. Always syncs the tray badge (even if 0) to clear any stale state
    // from a previous session or reload.
    checkUnread(true);

    return true;
  },

  outlookWebAppNotifications: () => {
    // Find notification pane by semantic attribute (more stable than CSS classes)
    const notificationPane = document.querySelector('[data-app-section="NotificationPane"]');

    if (!notificationPane) {
      console.log(`No notification pane found for calendar reminders`);
      return false;
    }

    console.log("Successfully found notification pane");

    // Store the pane for the calendar watchdog, independent of the inbox.
    notificationPaneRef = notificationPane;
    // Tear down any stale calendar handler before registering a new one.
    teardownCalendarHandler();
    // Restore the ref after teardown (teardown clears it).
    notificationPaneRef = notificationPane;

    const checkNotifications = (suppressNotification = false) => {
      // Detect detached notification pane (OWA re-render) and schedule rebind.
      // The MutationObserver callback also checks this, but a replaced parent
      // with no further mutation on the detached subtree may not fire the callback.
      // The dedicated calendar watchdog is the safety net for that.
      if (!notificationPane.isConnected) {
        console.log('[Harbour] Notification pane detached (checkNotifications); scheduling rebind');
        teardownCalendarHandler();
        scheduleRebind();
        return false;
      }

      // Query directly for reminder elements within the notification pane
      // More stable than using intermediate container class
      const reminderElements = notificationPane.querySelectorAll('[reminder]');
      const reminderCount = reminderElements.length;

      console.log(`Found ${reminderCount} calendar reminder(s)`);
      // Only show notification if reminder count increased
      if (reminderCount > lastReminderCount && !suppressNotification) {
        // Anti-spam: only show notification if enough time has passed
        const now = new Date();
        const timeSinceLastNotification = lastCalendarNotificationTime
          ? now - lastCalendarNotificationTime
          : Infinity;

        console.log('Calendar notification check:', {
          reminderCount,
          lastReminderCount,
          timeSinceLastNotification,
          willShow: timeSinceLastNotification > CONFIG.calendarReminderThrottleMs
        });

        if (!lastCalendarNotificationTime || timeSinceLastNotification > CONFIG.calendarReminderThrottleMs) {
          const showDetails =
            window.prospectMailConfig &&
            window.prospectMailConfig.showNotificationContent === true;
          showNotification({
            kind: "calendar",
            count: reminderCount,
            details: showDetails
              ? formatReminderDetails(reminderElements)
              : "",
          });
          lastCalendarNotificationTime = now;
        } else {
          console.log(`Calendar notification suppressed by anti-spam (need to wait ${CONFIG.calendarReminderThrottleMs}ms)`);
        }
      }

      // Update tracked count
      lastReminderCount = reminderCount;
    };

    // Observe for DOM changes. If the pane is replaced, detect and rebind.
    calendarObserver = new MutationObserver(() => {
      if (!notificationPane.isConnected) {
        console.log('[Harbour] Notification pane detached (mutation); scheduling rebind');
        teardownCalendarHandler();
        scheduleRebind();
        return;
      }
      debounce(checkNotifications, CONFIG.mutationDebounceMs, "notification-mutation");
    });
    calendarObserver.observe(notificationPane, {
      childList: true,
      subtree: true,
    });

    // Calendar monitoring must continue in views with no inbox node.
    _currentCalendarTick = () => {
      if (notificationPaneRef && !notificationPaneRef.isConnected) {
        teardownCalendarHandler();
        scheduleRebind();
      }
    };
    calendarWatchdogTimer = setInterval(_currentCalendarTick, CONFIG.unreadCheckIntervalMs);

    // Initial check
    checkNotifications(true);

    return true;
  },
};

const initializeEmailMonitoring = () => {
  // Native Electron notifications don't require permission requests
  // The main process handles notification permissions
  if (!loginCheckStarted) {
    startLoginCheck();
    loginCheckStarted = true;
  }

  const hbMs = heartbeatIntervalMs();
  if (hbMs > 0 && !heartbeatTimer && typeof window.electronAPI?.observerHeartbeat === 'function') {
    sendHeartbeat();
    heartbeatTimer = setInterval(sendHeartbeat, hbMs);
  }

  // Sign-in pages do not contain the Outlook mail/reminder DOM. Avoid an
  // endless retry loop while the user completes interactive authentication.
  if (isOnLoginPage()) return;

  const failedHandlers = [];

  for (const interfaceType in observeUnreadHandlers) {
    if (activeHandlers.has(interfaceType)) continue;
    const handler = observeUnreadHandlers[interfaceType];
    const started = handler();

    if (started) {
      console.log(`Successfully connected to ${interfaceType} interface`);
      activeHandlers.add(interfaceType);
    } else {
      console.log(`Failed to connect to ${interfaceType} interface`);
      failedHandlers.push(interfaceType);
    }
  }

  if (failedHandlers.length > 0) {
    if (handlerRetryTimer) clearTimeout(handlerRetryTimer);
    handlerRetryTimer = setTimeout(
      initializeEmailMonitoring,
      CONFIG.handlerRetryDelayMs
    );
  }
};

const debounce = (() => {
  const timers = {};

  const fn = (callback, wait, id = "default") => {
    if (timers[id]) clearTimeout(timers[id]);
    timers[id] = setTimeout(callback, wait);
  };

  // B4: Cancel a specific debounce timer by id so teardown doesn't leave
  // a stale callback scheduled against a detached element.
  fn.cancel = (id = "default") => {
    if (timers[id]) { clearTimeout(timers[id]); delete timers[id]; }
  };

  return fn;
})();

// Auto-start only in the page (where this script is injected via
// executeJavaScript). In a Node test harness `window` is absent, so we skip the
// browser bootstrap and instead expose the detection helpers for unit tests.
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  initializeEmailMonitoring();
} else if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CONFIG,
    isOnLoginPageUrl,
    isOnLoginPage,
    rejectionMessage,
    isAuthNeededRejection,
    formatReminderDetails,
    parseUnreadTitle,
    recordAuthNeeded,
    reportLoginRequired,
    startLoginCheck,
    // Test hook: reset the module's login-detection state between scenarios.
    _resetLoginStateForTest() {
      loginRequiredReported = false;
      authNeededHits = [];
    },
    // Test hook: reset unread tracking state between scenarios.
    _resetUnreadStateForTest() {
      lastUnreadCount = 0;
      lastNotifiedCount = 0;
      lastUnreadNotificationTime = undefined;
      lastReminderCount = 0;
      lastCalendarNotificationTime = undefined;
      pendingLowerCount = -1;
      hasBaselined = false;
    },
    // Expose for assertions in tests.
    _getLastNotifiedCount() { return lastNotifiedCount; },
    _getLastUnreadCount() { return lastUnreadCount; },
    _getPendingLowerCount() { return pendingLowerCount; },
    _isHasBaselined() { return hasBaselined; },
    // Test hook: run the email monitoring initialisation with the caller's
    // global window/document already set up. Returns the activeHandlers set.
    _initializeForTest() {
      activeHandlers.clear();
      teardownUnreadHandler();
      teardownCalendarHandler();
      if (handlerRetryTimer) { clearTimeout(handlerRetryTimer); handlerRetryTimer = null; }
      hasBaselined = false;
      pendingLowerCount = -1;
      initializeEmailMonitoring();
      return activeHandlers;
    },
    // Test hook: simulate a handler rebind (the retry timer firing initializeEmailMonitoring)
    // WITHOUT resetting hasBaselined.  Use this instead of _initializeForTest() when the
    // scenario under test is a reconnect after a detach, not a first startup.
    _simulateRebindForTest() {
      activeHandlers.clear();
      teardownUnreadHandler();
      teardownCalendarHandler();
      if (handlerRetryTimer) { clearTimeout(handlerRetryTimer); handlerRetryTimer = null; }
      // hasBaselined intentionally NOT reset — rebind must keep the existing baseline
      // so mail that arrived during detach still triggers an alert (B2 fix).
      pendingLowerCount = -1;
      initializeEmailMonitoring();
      return activeHandlers;
    },
    // Test hook: synchronously invoke one interval tick (checkUnread + watchdog)
    // without advancing real wall-clock time.  Requires _initializeForTest() to
    // have been called first so _currentIntervalTick is set.
    _forceIntervalTickForTest() {
      if (typeof _currentIntervalTick === 'function') _currentIntervalTick();
      if (typeof _currentCalendarTick === 'function') _currentCalendarTick();
    },
    // Test hook: cancel all live timers and disconnect observers so Node's event loop can drain.
    _clearTimersForTest() {
      teardownUnreadHandler();
      teardownCalendarHandler();
      if (handlerRetryTimer) { clearTimeout(handlerRetryTimer); handlerRetryTimer = null; }
      activeHandlers.clear();
    },
  };
}
