const Store = require('electron-store');

// Note: This module is loaded after app.setPath() in main.js has set the userData path
// to 'prospect-mail', ensuring settings stay in the same directory location.

// Centralized settings store with defaults
const settings = new Store({
  name: 'settings',
  clearInvalidConfig: true,  // Auto-handle corrupted configs
  defaults: {
    // outlook.cloud.microsoft is Microsoft's unified-domain Outlook host and is
    // now the principal URL. The legacy office.com / office365.com / live.com
    // hosts remain valid endpoints and are kept for compatibility.
    urlMainWindow: "https://outlook.cloud.microsoft/mail",
    showWindowFrame: true,
    hideOnClose: true,
    // Default off so minimize behaves like a standard window (stays in the
    // taskbar), mirroring Teams for Linux. hideOnClose still sends the app to
    // the tray, which is the more useful "keep running in background" case.
    hideOnMinimize: false,
    // Startup window state is a single choice: "normal" | "minimized" | "maximized".
    startupWindowState: "normal",
    // Positive phrasing: true = show desktop notifications for new mail.
    showUnreadNotifications: true,
    // Keep notification bodies private by default. Users can opt in to showing
    // calendar subject/time/location details on the desktop lock screen.
    showNotificationContent: false,
    // Which folders drive the unread badge and new-mail notifications:
    //   "inbox"     — the Inbox folder only (default, original behaviour)
    //   "favorites" — sum of unread across the Outlook Favorites folders
    unreadNotificationSource: "inbox",
    // Observer liveness heartbeat (H-04). Both in milliseconds; 0 disables.
    // Interval: how often the page observer sends a heartbeat to main.
    observerHeartbeatIntervalMs: 30000,
    // Timeout: silence after which main warns (0 disables the watchdog).
    observerHeartbeatTimeoutMs: 90000,
    // Linux mailto integration is opt-in from the tray menu. The package does
    // not advertise itself as a handler until the user explicitly confirms.
    mailtoHandlerEnabled: false,
    previousMailtoHandler: undefined,
    customBrowserPath: undefined
  }
});

// One-time migration from the pre-1.3.0 settings schema to the current one.
// Done imperatively (guarded by has()) rather than with electron-store's
// version-keyed migrations, which behave unreliably across prerelease (-beta)
// version strings. Legacy keys are no longer in `defaults`, so has() is true
// only for values a previous version actually persisted to disk.
migrateLegacySettings(settings);

function migrateLegacySettings(store) {
  // startMinimized + startMaximized booleans -> startupWindowState enum.
  // startMinimized wins if both were somehow set.
  if (store.has("startMinimized") || store.has("startMaximized")) {
    const wasMinimized = store.get("startMinimized", false);
    const wasMaximized = store.get("startMaximized", false);
    store.set(
      "startupWindowState",
      wasMinimized ? "minimized" : wasMaximized ? "maximized" : "normal"
    );
    store.delete("startMinimized");
    store.delete("startMaximized");
  }

  // disableUnreadNotifications (negated) -> showUnreadNotifications (positive).
  if (store.has("disableUnreadNotifications")) {
    store.set(
      "showUnreadNotifications",
      !store.get("disableUnreadNotifications")
    );
    store.delete("disableUnreadNotifications");
  }
}

module.exports = settings;
