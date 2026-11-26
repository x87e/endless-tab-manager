/*
 * background.js — the extension's background "service worker".
 *
 * WHAT THIS FILE DOES
 * Chrome runs this script in the background, separate from any visible page.
 * Its job is to keep a small record ("metadata") about every open browser tab:
 * when the tab was first seen and where it sat in the tab strip. The side panel
 * reads that record later so it can sort live tabs by "when they were opened".
 *
 * It also makes sure saved data is loaded and upgraded when the extension is
 * installed, and makes the toolbar button open the side panel.
 *
 * NOTES FOR READERS NEW TO JAVASCRIPT
 * - `async function` marks a function that can pause with `await` while it waits
 *   for slow work (such as reading storage) without freezing the browser.
 * - A "Promise" is an object standing for a result that will arrive later.
 * - `chrome.*` is the browser's extension API, supplied by Chrome itself.
 */

// Strict mode makes JavaScript report common mistakes as errors instead of
// silently ignoring them (for example, using a variable that was never declared).
"use strict";

// Load the shared helper library. In a service worker, `importScripts` runs
// another script file in this same context, so everything it defines becomes
// available here. shared.js places its helpers on `globalThis.EndlessTabManager`.
importScripts("shared.js");

// Short alias for the shared helper library, so we can write `ETM.loadState()`
// instead of `globalThis.EndlessTabManager.loadState()` everywhere.
const ETM = globalThis.EndlessTabManager;

// The extension page opened in a normal tab when the side panel is unavailable.
const MANAGER_PAGE_PATH = "sidepanel.html";

// Position recorded for a tab whose place in the tab strip is unknown.
const UNKNOWN_TAB_INDEX = 0;

// ---------------------------------------------------------------------------
// Toolbar icon that follows the system light/dark theme.
//
// Chrome's manifest cannot list separate icons for light and dark themes, and
// this service worker cannot check the theme itself (it has no window, so no
// `matchMedia`). So background.js opens a hidden "offscreen document"
// (offscreen-theme.html) that watches the theme and sends a message here
// whenever it changes; we then swap the icon with chrome.action.setIcon.
// ---------------------------------------------------------------------------

// The hidden helper page that watches the light/dark preference.
const THEME_WATCHER_PAGE_PATH = "offscreen-theme.html";

// Why the offscreen page exists, shown by Chrome in its internal tools.
const THEME_WATCHER_JUSTIFICATION = "Detect the light or dark system theme so the toolbar icon stays visible.";

// The message type the theme watcher (and the side panel) send. Keep it
// identical to COLOR_SCHEME_MESSAGE_TYPE in offscreen-theme.js and sidepanel.js.
const COLOR_SCHEME_MESSAGE_TYPE = "endless-tab-manager:color-scheme";

// The original dark icon: used on light themes, where dark stands out.
// Keys are the icon sizes in pixels that Chrome asks for.
const ICON_PATHS_FOR_LIGHT_THEME = {
  16: "icon-16.png",
  32: "icon-32.png",
  48: "icon-48.png"
};

// The inverted light icon: used on dark themes, where light stands out.
const ICON_PATHS_FOR_DARK_THEME = {
  16: "icon-light-16.png",
  32: "icon-light-32.png",
  48: "icon-light-48.png"
};

// While an offscreen page is being created this holds the pending Promise, so
// two calls arriving at once do not both try to create it (Chrome allows only
// one offscreen page per extension and would report an error for the second).
let themeWatcherCreation = null;

// A "queue" of metadata changes. Many tab events can fire at nearly the same
// moment; if each one read, changed and wrote the metadata at the same time,
// one write could overwrite another. Instead every change is chained onto this
// Promise so they run strictly one after another. It starts as an
// already-finished Promise, meaning "nothing is waiting".
let metadataQueue = Promise.resolve();

/**
 * Runs `task` only after every previously queued metadata task has finished.
 *
 * @param {Function} task - An async function that reads and/or writes metadata.
 * @returns {Promise} Settles when this particular task has finished (or failed).
 */
function serializeMetadataChange(task) {
  // `.then(task, task)` runs the task whether the previous task succeeded or
  // failed, so one failure never blocks the rest of the queue.
  const run = metadataQueue.then(task, task);
  // The queue itself must never stay in a failed state, so we attach an empty
  // error handler to the copy we keep. The caller still receives `run`, which
  // carries the real success or failure of this task.
  metadataQueue = run.catch(() => {});
  return run;
}

/**
 * Builds the lookup key used to store one tab's metadata.
 * Tab ids are only unique together with their window, so the key combines both,
 * for example "12:345" means window 12, tab 345.
 *
 * @param {object} tab - A Chrome tab object with `windowId` and `id` properties.
 * @returns {string} The key in the form "windowId:tabId".
 */
function metadataKey(tab) {
  // Backtick strings are "template literals": `${...}` inserts a value.
  return `${tab.windowId}:${tab.id}`;
}

/**
 * Records metadata for a single tab, but only if we do not already know it.
 *
 * @param {object} tab - The Chrome tab to record.
 * @param {boolean} createdAtReliable - true when we saw the tab being created
 *   (so the timestamp is accurate); false when we only noticed it later.
 */
async function trackTab(tab, createdAtReliable) {
  // Ignore anything that is not a real tab with numeric ids.
  if (!tab || !Number.isFinite(tab.id) || !Number.isFinite(tab.windowId)) return;
  // Read the current metadata collection from storage.
  const metadata = await ETM.loadTabMetadata();
  const key = metadataKey(tab);
  // Only add an entry the first time; existing entries keep their original time.
  if (!metadata[key]) {
    metadata[key] = {
      // The moment we first saw the tab, as an ISO text date.
      createdAt: ETM.nowIso(),
      // `Boolean(...)` turns any value into a plain true/false.
      createdAtReliable: Boolean(createdAtReliable),
      // The tab's position in its window when first seen.
      // `condition ? a : b` means "if condition then a, otherwise b".
      firstIndex: Number.isFinite(tab.index) ? tab.index : UNKNOWN_TAB_INDEX
    };
    await ETM.saveTabMetadata(metadata);
  }
}

/**
 * Brings the metadata in line with every tab that is open right now:
 * adds entries for tabs we have never seen and removes entries for tabs that
 * no longer exist. Used at install time and at browser start-up.
 */
async function trackExistingTabs() {
  // An empty query `{}` asks Chrome for every tab in every window.
  const tabs = await chrome.tabs.query({});
  const metadata = await ETM.loadTabMetadata();
  // A Set is a collection of unique values; here it holds keys of open tabs.
  const activeKeys = new Set();
  // Tracks whether anything changed, so we only write to storage when needed.
  let changed = false;

  // Step 1: add any open tab that has no metadata yet.
  for (const tab of tabs) {
    const key = metadataKey(tab);
    activeKeys.add(key);
    if (!metadata[key]) {
      metadata[key] = {
        createdAt: ETM.nowIso(),
        // We did not see these tabs being created, so the time is a best guess.
        createdAtReliable: false,
        firstIndex: Number.isFinite(tab.index) ? tab.index : UNKNOWN_TAB_INDEX
      };
      changed = true;
    }
  }

  // Step 2: remove metadata for tabs that are no longer open.
  for (const key of Object.keys(metadata)) {
    if (!activeKeys.has(key)) {
      delete metadata[key];
      changed = true;
    }
  }

  // Save once, only if step 1 or step 2 changed something.
  if (changed) await ETM.saveTabMetadata(metadata);
}

/**
 * Deletes the metadata for a tab that has been closed.
 *
 * @param {number} tabId - The closed tab's id.
 * @param {number} windowId - The id of the window the tab was in.
 */
async function removeTabMetadata(tabId, windowId) {
  const metadata = await ETM.loadTabMetadata();
  // Same "windowId:tabId" format as metadataKey(), built from separate values.
  const key = `${windowId}:${tabId}`;
  if (metadata[key]) {
    delete metadata[key];
    await ETM.saveTabMetadata(metadata);
  }
}

/**
 * Moves a tab's metadata when the tab is dragged into a different window.
 * The tab id stays the same but the window part of the key changes.
 *
 * @param {number} tabId - The moved tab's id.
 * @param {number} newWindowId - The id of the window it now belongs to.
 */
async function moveTabMetadata(tabId, newWindowId) {
  const metadata = await ETM.loadTabMetadata();
  // Find the existing key that ends with ":<tabId>", whatever its old window was.
  const oldKey = Object.keys(metadata).find((key) => key.endsWith(`:${tabId}`));
  // Nothing recorded for this tab, so there is nothing to move.
  if (!oldKey) return;
  const newKey = `${newWindowId}:${tabId}`;
  // Copy the entry to its new key, then remove the old one (if it differs).
  metadata[newKey] = metadata[oldKey];
  if (newKey !== oldKey) delete metadata[oldKey];
  await ETM.saveTabMetadata(metadata);
}

/**
 * Shows the toolbar icon that suits the current light/dark theme.
 *
 * @param {boolean} dark - true when the system/browser uses a dark theme.
 */
async function applyToolbarIcon(dark) {
  // Light icon on dark themes; the original dark icon on light themes.
  const iconPaths = dark ? ICON_PATHS_FOR_DARK_THEME : ICON_PATHS_FOR_LIGHT_THEME;
  await chrome.action.setIcon({ path: iconPaths });
}

/**
 * Makes sure the hidden theme-watcher page (offscreen-theme.html) is open.
 * It stays open in the background and reports every light/dark change.
 * Does nothing in Chromium browsers that lack the offscreen API; there the
 * side panel reports the theme whenever it is opened instead.
 */
async function ensureThemeWatcher() {
  // `?.` gives undefined (no crash) if this browser has no offscreen API.
  if (!chrome.offscreen?.createDocument || !chrome.runtime.getContexts) return;

  // Is the watcher page already open? getContexts lists the extension's
  // currently open pages; we ask only for offscreen ones at our address.
  const watcherUrl = chrome.runtime.getURL(THEME_WATCHER_PAGE_PATH);
  const existing = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [watcherUrl]
  });
  if (existing.length > 0) return;

  // Another call is already creating it: wait for that one instead.
  if (themeWatcherCreation) {
    await themeWatcherCreation;
    return;
  }

  // MATCH_MEDIA is the reason Chrome provides for exactly this job: checking
  // CSS media queries such as prefers-color-scheme from a hidden page.
  themeWatcherCreation = chrome.offscreen.createDocument({
    url: THEME_WATCHER_PAGE_PATH,
    reasons: [chrome.offscreen.Reason.MATCH_MEDIA],
    justification: THEME_WATCHER_JUSTIFICATION
  });
  try {
    await themeWatcherCreation;
  } finally {
    // Whether it worked or failed, the creation is no longer in progress.
    themeWatcherCreation = null;
  }
}

/**
 * One-off set-up work, run when the extension is installed/updated and each
 * time this background script starts.
 */
async function initialise() {
  // Loading then saving the state upgrades any older saved data to the current
  // format (loadState() repairs and normalises what it reads).
  const state = await ETM.loadState();
  await ETM.saveState(state);
  // Start watching the light/dark theme so the toolbar icon can follow it.
  // A failure here must not stop the rest of set-up, so errors are ignored.
  await ensureThemeWatcher().catch(() => {});
  // Record every tab that is already open.
  await serializeMetadataChange(trackExistingTabs);
  // Ask Chrome to open the side panel when the toolbar button is clicked.
  // `?.` ("optional chaining") safely gives `undefined` instead of crashing
  // when `chrome.sidePanel` does not exist in this browser.
  if (chrome.sidePanel?.setPanelBehavior) {
    try {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    } catch {
      // The action click fallback below remains available on Chromium variants.
    }
  }
}

// ---------------------------------------------------------------------------
// Event listeners. Each `addListener` call tells Chrome "run this function
// whenever that event happens". `.catch(() => {})` deliberately ignores errors
// so one failed update cannot crash the background script.
// ---------------------------------------------------------------------------

// Fired when the extension is first installed, updated, or Chrome is updated.
chrome.runtime.onInstalled.addListener(() => {
  initialise().catch(() => {});
});

// Fired when the browser starts up: re-sync metadata with the restored tabs.
chrome.runtime.onStartup.addListener(() => {
  serializeMetadataChange(trackExistingTabs).catch(() => {});
});

// A light/dark theme report from the hidden theme watcher (or the side panel):
// switch the toolbar icon to match. Any other message is ignored here.
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== COLOR_SCHEME_MESSAGE_TYPE) return;
  // `Boolean(...)` guards against anything other than a plain true/false.
  applyToolbarIcon(Boolean(message.dark)).catch(() => {});
});

// A new tab was opened: we saw it happen, so its creation time is reliable.
chrome.tabs.onCreated.addListener((tab) => {
  serializeMetadataChange(() => trackTab(tab, true)).catch(() => {});
});

// A tab changed (for example it loaded a new page). If we somehow missed its
// creation, record it now; the time is then only approximate. A leading `_`
// on a parameter name signals "this value is received but not used".
chrome.tabs.onUpdated.addListener((_tabId, _changeInfo, tab) => {
  serializeMetadataChange(() => trackTab(tab, false)).catch(() => {});
});

// A tab was closed: forget it.
chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  serializeMetadataChange(() => removeTabMetadata(tabId, removeInfo.windowId)).catch(() => {});
});

// A tab was moved into another window: update its key.
chrome.tabs.onAttached.addListener((tabId, attachInfo) => {
  serializeMetadataChange(() => moveTabMetadata(tabId, attachInfo.newWindowId)).catch(() => {});
});

// Chrome sometimes swaps one tab for another behind the scenes (for example
// when pre-rendering a page). Carry the old tab's metadata over to the new tab.
chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
  serializeMetadataChange(async () => {
    try {
      const tab = await chrome.tabs.get(addedTabId);
      const metadata = await ETM.loadTabMetadata();
      // Look for the entry belonging to the tab that was swapped out.
      const oldKey = Object.keys(metadata).find((key) => key.endsWith(`:${removedTabId}`));
      if (oldKey) {
        // Re-file the old entry under the new tab's key.
        metadata[metadataKey(tab)] = metadata[oldKey];
        delete metadata[oldKey];
        await ETM.saveTabMetadata(metadata);
      } else {
        // No old entry: just start tracking the new tab.
        await trackTab(tab, false);
      }
    } catch {
      // A replaced tab can disappear again before its metadata is queried.
    }
  }).catch(() => {});
});

// Fallback for Chromium browsers without the side panel feature: clicking the
// toolbar button opens the manager in an ordinary tab instead.
if (!chrome.sidePanel?.setPanelBehavior) {
  chrome.action.onClicked.addListener(() => {
    chrome.tabs.create({ url: chrome.runtime.getURL(MANAGER_PAGE_PATH) });
  });
}

// Run set-up every time this background script is (re)started by Chrome.
initialise().catch(() => {});
