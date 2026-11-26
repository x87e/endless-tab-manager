/*
 * sidepanel.js — everything the user sees and clicks in the manager.
 *
 * WHAT THIS FILE DOES
 * It drives sidepanel.html, which is shown in two places:
 *   - the browser's side panel (the default), and
 *   - a full browser tab, the "expanded view" (when the page URL has ?mode=expanded).
 *
 * The page has three views, picked with the tabs at the top:
 *   - "live"   : the tabs currently open in this browser window;
 *   - "saved"  : every tab saved in the library (optionally only one group's);
 *   - "groups" : the saved groups, each shown as a card.
 *
 * HOW IT IS ORGANISED (top to bottom)
 *   1. Constants, page elements and the in-memory "model" (the page's data).
 *   2. Small helpers: Chrome API wrappers, element builders, toasts, theme.
 *   3. Remembering UI state (view, search, scroll) between openings.
 *   4. Loading data and choosing which items to show (filter + sort).
 *   5. Building the on-screen rows, cards and details ("rendering").
 *   6. Changing saved data safely (mutateState) and dialogs.
 *   7. Actions: save, close, open, restore, mark done, delete, groups...
 *   8. Context menus, export/import, settings, undo history, sorting.
 *   9. Wiring buttons, keyboard shortcuts and browser events to actions.
 *
 * NOTES FOR READERS NEW TO JAVASCRIPT
 * - The page is built from "DOM elements": JavaScript objects for each piece
 *   of HTML. `document.getElementById("x")` finds the element with id="x".
 * - `element.addEventListener("click", fn)` runs `fn` when it is clicked.
 * - `async`/`await` let a function wait for slow work without freezing the page.
 * - `x?.y` gives undefined (instead of crashing) when x is null or undefined.
 * - `a ?? b` means "a, unless a is null/undefined, then b".
 * - `` `text ${value}` `` is a template string that inserts `value`.
 */

// Strict mode: report common mistakes as errors instead of ignoring them.
"use strict";

// ===========================================================================
// 1. Constants, page elements and the model
// ===========================================================================

// Short alias for the shared helper library defined in shared.js.
const ETM = globalThis.EndlessTabManager;
// Storage key for remembering where the user was (view, search, scroll...).
// Defined in shared.js so every storage key name lives in one place.
const UI_STATE_KEY = globalThis.EndlessTabManager.UI_STATE_KEY;
// Which layout we are in: "expanded" (full tab) or "sidepanel" (default),
// read from the page address, e.g. sidepanel.html?mode=expanded.
const DISPLAY_MODE = new URLSearchParams(location.search).get("mode") === "expanded"
  ? "expanded"
  : "sidepanel";
// Full addresses of this extension's own pages.
const EXPANDED_URL = chrome.runtime.getURL("sidepanel.html?mode=expanded");
const DEFERRED_URL = chrome.runtime.getURL("deferred.html");
// How many tab icons a group card shows before "+N more".
const GROUP_PREVIEW_LIMIT = 5;

// --- Timing values, all in milliseconds (1000 ms = 1 second) ---
// How long a pop-up "toast" message stays visible. Errors stay longer so
// there is time to read them.
const TOAST_ERROR_DURATION_MS = 5200;
const TOAST_SUCCESS_DURATION_MS = 3200;
// Pause before saving UI state, so a burst of changes causes only one write.
const UI_STATE_SAVE_DELAY_MS = 120;
// Longer pause for scrolling, which fires many events per second.
const SCROLL_STATE_SAVE_DELAY_MS = 180;
// Default pause before reloading data after something changes.
const RELOAD_DELAY_MS = 80;
// Shorter pauses used after particular events (see where each is used).
const RELOAD_AFTER_SAVE_DELAY_MS = 30;
const RELOAD_AFTER_STORAGE_CHANGE_DELAY_MS = 40;
const RELOAD_AFTER_TAB_ACTIVATED_DELAY_MS = 50;
// Tabs fire "updated" many times while a page loads, so wait a little longer.
const RELOAD_AFTER_TAB_UPDATED_DELAY_MS = 180;
// Small pause before selecting the text in a dialog's input box, giving the
// dialog time to appear first.
const PROMPT_SELECT_DELAY_MS = 20;
// How long to keep a downloaded export file's temporary address alive.
const DOWNLOAD_URL_LIFETIME_MS = 1000;

// --- Size and layout values ---
// Longest search text and placeholder-tab title accepted (in characters).
const MAX_SEARCH_LENGTH = 500;
const MAX_DEFERRED_TITLE_LENGTH = 500;
// Approximate width of the group "•••" menu, so it opens to the button's left.
const GROUP_MENU_WIDTH_PX = 160;
// Gap between the "•••" button and the menu opened beneath it.
const GROUP_MENU_GAP_PX = 4;
// Minimum gap kept between a pop-up menu and the edge of the window.
const MENU_EDGE_MARGIN_PX = 6;
// Spaces used to indent the exported JSON so it is easy to read.
const EXPORT_JSON_INDENT_SPACES = 2;
// "YYYY-MM-DD" is the first 10 characters of an ISO date; used in file names.
const ISO_DATE_PART_LENGTH = 10;

// Tell the CSS which layout we are in (sets data-display-mode on <html>).
document.documentElement.dataset.displayMode = DISPLAY_MODE;

// Every page element this script uses, looked up once by its id.
// The result is an object such as { "undo-button": <button>, ... }, so code
// can write `elements["undo-button"]` (or `elements.content` for simple names).
// `Object.fromEntries` turns a list of [name, value] pairs into such an object.
const elements = Object.fromEntries(
  [
    "summary-text", "undo-button", "theme-button", "more-button", "more-menu", "display-mode-command",
    "live-count", "saved-count", "group-count", "live-actions", "save-session-button",
    "save-close-button", "search-input", "filter-row", "sort-select", "sort-direction-button",
    "status-filter-wrap", "status-filter", "group-filter-chip", "group-filter-name",
    "clear-group-filter", "selection-bar", "selection-count", "selection-actions",
    "clear-selection-button", "content", "loading-state", "item-list", "empty-state",
    "empty-title", "empty-message", "empty-action", "footer-hint", "select-all-button",
    "context-menu", "toast", "import-file", "prompt-dialog", "prompt-form", "prompt-title",
    "prompt-message", "prompt-label", "prompt-input", "prompt-submit", "confirm-dialog",
    "confirm-form", "confirm-title", "confirm-message", "confirm-submit", "group-dialog",
    "group-form", "group-select", "new-group-input", "auto-dialog", "auto-form", "auto-message",
    "import-dialog", "import-form", "import-summary", "settings-dialog", "settings-form",
    "theme-select", "duplicate-select", "close-pinned-input", "restore-background-input",
    "history-dialog", "history-form", "history-list"
  ].map((id) => [id, document.getElementById(id)])
);

// The "model": all the data the page currently knows about. The screen is
// always redrawn from this object by render().
const model = {
  view: "live",                         // which view is showing: "live", "saved" or "groups"
  state: ETM.defaultState(),            // the saved library (tabs, groups, settings)
  liveTabs: [],                         // tabs open in this window right now
  metadata: {},                         // open-time info recorded by background.js
  history: [],                          // undo snapshots, newest first
  selected: new Set(),                  // keys of rows ticked with their checkbox
  expandedKey: null,                    // key of the row whose details are open
  expandedGroupPreviews: new Set(),     // group ids whose icon preview is expanded
  activeGroupId: null,                  // group being viewed in "saved", if any
  search: "",                           // current text in the search box
  pendingImport: null,                  // a parsed backup waiting for confirmation
  visibleKeys: [],                      // keys of rows currently on screen
  scrollPositions: { live: 0, saved: 0, groups: 0 }, // remembered scroll per view
  pendingScrollRestore: true,           // restore scroll position on next render
  windowId: null,                       // id of the browser window we belong to
  loaded: false                         // true after the first data load
};

// Counter used to ignore out-of-date loads (see loadModel).
let renderSequence = 0;
// Timer handles, so a pending delayed action can be cancelled and restarted.
let renderTimer = null;
let toastTimer = null;
let uiSaveTimer = null;
// Queue that makes changes to saved data run one at a time (see mutateState).
let stateMutationQueue = Promise.resolve();

// ===========================================================================
// 2. Small helpers
// ===========================================================================

/**
 * Calls a callback-style Chrome function and returns a Promise instead, so it
 * can be used with `await`. For example chromeCall(chrome.tabs, "query", {...}).
 *
 * @param {object} target - The Chrome API object, e.g. chrome.tabs.
 * @param {string} method - The function name on that object, e.g. "query".
 * @param {...*} args - Arguments to pass before the callback.
 */
function chromeCall(target, method, ...args) {
  return new Promise((resolve, reject) => {
    target[method](...args, (result) => {
      // Chrome reports callback errors through `runtime.lastError`.
      const error = chrome.runtime?.lastError;
      if (error) reject(new Error(error.message));
      else resolve(result);
    });
  });
}

// Short, Promise-returning versions of the Chrome tab and window functions we use.
const queryTabs = (query) => chromeCall(chrome.tabs, "query", query);
const getCurrentTab = () => chromeCall(chrome.tabs, "getCurrent");
const createTab = (options) => chromeCall(chrome.tabs, "create", options);
const updateTab = (tabId, options) => chromeCall(chrome.tabs, "update", tabId, options);
const removeTabs = (tabIds) => chromeCall(chrome.tabs, "remove", tabIds);
const createWindow = (options) => chromeCall(chrome.windows, "create", options);
const updateWindow = (windowId, options) => chromeCall(chrome.windows, "update", windowId, options);

/**
 * Creates a page element.
 *
 * @param {string} tag - The HTML tag, e.g. "div" or "button".
 * @param {string} [className] - CSS class(es) to give it.
 * @param {*} [text] - Text to show inside it. Uses textContent, so the text is
 *   never treated as HTML (this keeps page titles from injecting markup).
 */
function makeElement(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/**
 * Sets the "expanded view" menu item to match the current layout: in the side
 * panel it offers to open the expanded view, and vice versa.
 */
function configureDisplayMode() {
  const command = elements["display-mode-command"];
  if (DISPLAY_MODE === "expanded") {
    command.dataset.command = "return-to-panel";
    command.textContent = "Return to side panel";
  } else {
    command.dataset.command = "open-expanded";
    command.textContent = "Open expanded view";
  }
}

// Run it once now, as the page loads.
configureDisplayMode();

/**
 * Creates a button. If `onClick` is given it runs on click, and any error it
 * throws is shown to the user as a toast instead of being lost.
 */
function makeButton(text, className, onClick) {
  const button = makeElement("button", className, text);
  // type="button" stops a button inside a form from submitting that form.
  button.type = "button";
  if (onClick) button.addEventListener("click", (event) => {
    // Stop the click also counting as a click on the row/card behind it.
    event.stopPropagation();
    // Promise.resolve(...) works for both normal and async handlers.
    Promise.resolve(onClick(event)).catch(showError);
  });
  return button;
}

/**
 * Shows a short message at the bottom of the panel, then hides it.
 *
 * @param {string} message - The text to show.
 * @param {string} type - "success" (default) or "error".
 */
function showToast(message, type = "success") {
  // Cancel the hide timer of any toast already showing.
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.className = `toast${type === "error" ? " error" : ""}`;
  elements.toast.hidden = false;
  toastTimer = setTimeout(() => {
    elements.toast.hidden = true;
  }, type === "error" ? TOAST_ERROR_DURATION_MS : TOAST_SUCCESS_DURATION_MS);
}

/** Shows any error (an Error object or plain text) as a red toast. */
function showError(error) {
  const message = error instanceof Error ? error.message : String(error || "Something went wrong.");
  showToast(message, "error");
}

/** true if the page should currently be dark (chosen, or by system setting). */
function currentThemeIsDark() {
  const setting = model.state.settings.theme;
  return setting === "dark" || (setting === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
}

/** Applies the theme setting to the page and updates the theme button. */
function applyTheme() {
  const theme = model.state.settings.theme;
  // The CSS reads data-theme on <html> to choose colours.
  document.documentElement.dataset.theme = theme;
  const dark = currentThemeIsDark();
  elements["theme-button"].classList.toggle("system-dark", theme === "system" && dark);
  elements["theme-button"].title = dark ? "Switch to light theme" : "Switch to dark theme";
  // aria-label is read out by screen readers.
  elements["theme-button"].setAttribute("aria-label", elements["theme-button"].title);
}

// ===========================================================================
// 3. Remembering UI state between openings
// ===========================================================================

/** Notes how far the current view is scrolled, so it can be restored later. */
function captureScrollPosition() {
  if (!model.loaded || !elements.content) return;
  model.scrollPositions[model.view] = Math.max(0, elements.content.scrollTop || 0);
}

/** The part of the model worth remembering when the panel is closed. */
function uiStateSnapshot() {
  return {
    view: model.view,
    activeGroupId: model.activeGroupId,
    expandedKey: model.expandedKey,
    search: model.search,
    scrollPositions: { ...model.scrollPositions },
    updatedAt: ETM.nowIso()
  };
}

/**
 * Puts back remembered UI state, checking every value because stored data
 * could be old or damaged.
 */
function restoreUiState(value) {
  if (!value || typeof value !== "object") return;
  if (["live", "saved", "groups"].includes(value.view)) model.view = value.view;
  model.activeGroupId = typeof value.activeGroupId === "string" ? value.activeGroupId : null;
  // Forget the group if it has since been deleted.
  if (model.activeGroupId && !model.state.groups.some((group) => group.id === model.activeGroupId)) {
    model.activeGroupId = null;
  }
  model.expandedKey = typeof value.expandedKey === "string" ? value.expandedKey : null;
  model.search = typeof value.search === "string" ? value.search.slice(0, MAX_SEARCH_LENGTH) : "";
  if (value.scrollPositions && typeof value.scrollPositions === "object") {
    for (const view of ["live", "saved", "groups"]) {
      const position = Number(value.scrollPositions[view]);
      if (Number.isFinite(position) && position >= 0) model.scrollPositions[view] = position;
    }
  }
  elements["search-input"].value = model.search;
  model.pendingScrollRestore = true;
}

/** Saves the UI state to storage straight away. */
async function saveUiState() {
  captureScrollPosition();
  await ETM.storageSet({ [UI_STATE_KEY]: uiStateSnapshot() });
}

/**
 * Saves the UI state after a short pause. Calling it again during the pause
 * restarts the pause ("debouncing"), so rapid changes cause only one save.
 */
function scheduleUiStateSave(delay = UI_STATE_SAVE_DELAY_MS) {
  clearTimeout(uiSaveTimer);
  uiSaveTimer = setTimeout(() => saveUiState().catch(() => {}), delay);
}

/** Call before switching view: remember this view's scroll, restore the next. */
function prepareViewChange() {
  captureScrollPosition();
  model.pendingScrollRestore = true;
}

/**
 * Formats an ISO date for display in the user's own language, e.g.
 * "25 Nov 2026, 22:46", or without the time when includeTime is false.
 */
function formatDate(value, includeTime = true) {
  if (!value || Number.isNaN(Date.parse(value))) return "Unknown";
  const options = includeTime
    ? { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }
    : { day: "numeric", month: "short", year: "numeric" };
  return new Intl.DateTimeFormat(undefined, options).format(new Date(value));
}

/** Short date for list rows: just the time if it was today, else e.g. "25 Nov". */
function formatShortDate(value) {
  if (!value || Number.isNaN(Date.parse(value))) return "Unknown time";
  const date = new Date(value);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
  }
  return new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(date);
}

// ===========================================================================
// 4. Loading data and choosing what to show
// ===========================================================================

/** true if the address is one of this extension's own pages (never listed). */
function ownExtensionPage(url) {
  return typeof url === "string" && url.startsWith(chrome.runtime.getURL(""));
}

/** The metadata background.js recorded for a live tab, or a blank default. */
function metadataForChromeTab(tab) {
  return model.metadata[`${tab.windowId}:${tab.id}`] || {
    createdAt: null,
    createdAtReliable: false,
    firstIndex: tab.index
  };
}

/**
 * Turns a Chrome tab into a "live record": the tab plus the extra fields the
 * list display needs. Its key looks like "live:123".
 */
function liveRecord(tab) {
  const metadata = metadataForChromeTab(tab);
  return {
    ...tab,
    recordType: "live",
    key: `live:${tab.id}`,
    liveTabId: tab.id,
    title: tab.title || tab.pendingUrl || tab.url || "Untitled tab",
    url: tab.url || tab.pendingUrl || "",
    domain: ETM.domainFromUrl(tab.url || tab.pendingUrl),
    originalIndex: tab.index,
    createdAt: metadata.createdAt,
    createdAtReliable: Boolean(metadata.createdAtReliable)
  };
}

/** Marks a saved tab as a "saved record" with a key like "saved:tab_...". */
function savedRecord(tab) {
  return { ...tab, recordType: "saved", key: `saved:${tab.id}` };
}

/**
 * Loads everything from storage and Chrome, then redraws the page.
 */
async function loadModel() {
  // Number this load. If a newer load starts while we are waiting, this one's
  // results are out of date and are thrown away (checked below).
  const sequence = ++renderSequence;
  // Promise.all runs all five reads at the same time and waits for them all.
  const [state, metadata, history, tabs, uiResult] = await Promise.all([
    ETM.loadState(),
    ETM.loadTabMetadata(),
    ETM.loadHistory(),
    queryTabs({ currentWindow: true }),
    ETM.storageGet(UI_STATE_KEY)
  ]);
  if (sequence !== renderSequence) return;
  model.state = state;
  model.metadata = metadata;
  model.history = history;
  // Hide this extension's own pages from the live list.
  model.liveTabs = tabs.filter((tab) => !ownExtensionPage(tab.url || tab.pendingUrl));
  model.windowId = tabs.find((tab) => Number.isFinite(tab.windowId))?.windowId ?? null;
  // Restore the remembered UI state only on the very first load.
  if (!model.loaded) restoreUiState(uiResult[UI_STATE_KEY]);
  if (model.activeGroupId && !state.groups.some((group) => group.id === model.activeGroupId)) {
    model.activeGroupId = null;
  }
  model.loaded = true;
  applyTheme();
  render();
}

/** Reloads after a short pause, merging bursts of events into one reload. */
function scheduleLoad(delay = RELOAD_DELAY_MS) {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => loadModel().catch(showError), delay);
}

/** The group currently being viewed in "saved", or null. */
function getActiveGroup() {
  return model.state.groups.find((group) => group.id === model.activeGroupId) || null;
}

/**
 * The sort order in use. A group being viewed has its own order; otherwise
 * the general setting applies.
 */
function currentSort() {
  const group = getActiveGroup();
  if (model.view === "saved" && group) {
    return { mode: group.sortMode, direction: group.sortDirection };
  }
  return { mode: model.state.settings.sortMode, direction: model.state.settings.sortDirection };
}

/**
 * The list of items the current view should show, after search, filters and
 * sorting: live records, saved records, or groups.
 */
function filteredItems() {
  const sort = currentSort();
  if (model.view === "live") {
    const items = model.liveTabs.map(liveRecord).filter((tab) => ETM.matchesSearch(tab, model.search));
    // Live tabs have no "saved" date, so that order falls back to tab order.
    return ETM.sortTabs(items, sort.mode === "saved" ? "initial" : sort.mode, sort.direction);
  }
  if (model.view === "saved") {
    const activeGroup = getActiveGroup();
    let items = model.state.tabs.map(savedRecord);
    // Only the viewed group's tabs, if a group is being viewed.
    if (activeGroup) items = items.filter((tab) => tab.groupIds.includes(activeGroup.id));
    // The to-do/done filter.
    const status = model.state.settings.statusFilter;
    if (status !== "all") items = items.filter((tab) => tab.status === status);
    items = items.filter((tab) => ETM.matchesSearch(tab, model.search));
    return ETM.sortTabs(items, sort.mode, sort.direction);
  }
  // "groups" view: a group matches if its name, or any of its tabs, matches.
  const needle = model.search.trim().toLocaleLowerCase();
  const groups = model.state.groups.filter((group) => {
    if (!needle) return true;
    if (group.name.toLocaleLowerCase().includes(needle)) return true;
    return model.state.tabs.some(
      (tab) => tab.groupIds.includes(group.id) && ETM.matchesSearch(tab, needle)
    );
  });
  // Groups sort by creation date for date-like orders, otherwise by name.
  groups.sort((a, b) => {
    const byDate = sort.mode === "saved" || sort.mode === "opened" || sort.mode === "initial";
    const result = byDate
      ? String(a.createdAt).localeCompare(String(b.createdAt))
      : a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
    return result * (sort.direction === "desc" ? -1 : 1);
  });
  return groups;
}

// ===========================================================================
// 5. Rendering (building what is on screen)
// ===========================================================================

/** Updates the counters, summary, view tabs and buttons at the top and bottom. */
function updateHeader(items) {
  elements["live-count"].textContent = String(model.liveTabs.length);
  elements["saved-count"].textContent = String(model.state.tabs.length);
  elements["group-count"].textContent = String(model.state.groups.length);
  // One summary line per view. `count === 1 ? "" : "s"` picks singular or plural.
  const summaries = {
    live: `${model.liveTabs.length} tab${model.liveTabs.length === 1 ? "" : "s"} in this window`,
    saved: `${model.state.tabs.length} saved tab${model.state.tabs.length === 1 ? "" : "s"}`,
    groups: `${model.state.groups.length} group${model.state.groups.length === 1 ? "" : "s"}`
  };
  elements["summary-text"].textContent = summaries[model.view];
  // Highlight the active view tab (aria-current tells screen readers).
  document.querySelectorAll(".view-tab").forEach((button) => {
    const active = button.dataset.view === model.view;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  // Show or hide controls that only make sense in certain views.
  elements["live-actions"].hidden = model.view !== "live";
  elements["status-filter-wrap"].hidden = model.view !== "saved";
  elements["select-all-button"].hidden = model.view === "groups" || items.length === 0;
  elements["footer-hint"].textContent = model.view === "groups"
    ? "Right-click a group for more options"
    : "Double-click a tab to open it";
  // Undo is only possible when there is history.
  elements["undo-button"].disabled = model.history.length === 0;
  elements["undo-button"].title = model.history.length
    ? `Undo: ${model.history[0].label}`
    : "Nothing to undo";
}

/** Makes the sort, direction, status and group-filter controls match the model. */
function updateFilters() {
  const sort = currentSort();
  elements["sort-select"].value = sort.mode;
  elements["sort-direction-button"].classList.toggle("descending", sort.direction === "desc");
  elements["sort-direction-button"].title = sort.direction === "asc" ? "Show descending order" : "Show ascending order";
  elements["status-filter"].value = model.state.settings.statusFilter;
  // The "viewing group X" chip only shows when a group is being viewed.
  const group = getActiveGroup();
  elements["group-filter-chip"].hidden = !(model.view === "saved" && group);
  if (group) elements["group-filter-name"].textContent = group.name;
}

/**
 * The small site icon for a row. Falls back to a letter if there is no icon
 * or it fails to load.
 */
function makeFavicon(record) {
  if (record.favIconUrl) {
    const image = makeElement("img", "favicon");
    image.src = record.favIconUrl;
    image.alt = "";
    // Do not tell the icon's server which page asked for it (privacy).
    image.referrerPolicy = "no-referrer";
    // If the image fails, swap it for the letter fallback (only ever once).
    image.addEventListener("error", () => {
      image.replaceWith(makeFaviconFallback(record));
    }, { once: true });
    return image;
  }
  return makeFaviconFallback(record);
}

/** A letter "icon": the first letter of the site name or title (or "?"). */
function makeFaviconFallback(record) {
  const initial = (record.domain || record.title || "?").replace(/^www\./i, "").charAt(0) || "?";
  return makeElement("span", "favicon-fallback", initial);
}

/**
 * One icon in a group card's preview strip. Hovering shows a tooltip with the
 * title and address; clicking opens the group with that tab highlighted.
 */
function makeGroupPreviewTab(group, tab) {
  const button = makeElement("button", "group-preview-tab");
  button.type = "button";
  button.setAttribute("aria-label", `View saved tab: ${tab.title || "Untitled saved tab"}`);
  const tooltip = makeElement("span", "group-tab-tooltip");
  // A unique id links the tooltip to its button for screen readers.
  const tooltipId = ETM.makeId("group-tab-tooltip");
  tooltip.id = tooltipId;
  tooltip.setAttribute("role", "tooltip");
  tooltip.append(
    makeElement("strong", "", tab.title || "Untitled saved tab"),
    makeElement("span", "", tab.url || "URL unavailable")
  );
  button.setAttribute("aria-describedby", tooltipId);
  button.append(makeFavicon(tab), tooltip);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    viewGroup(group.id, tab.id).catch(showError);
  });
  // Stop a double-click here from restoring the whole group (the card's double-click).
  button.addEventListener("dblclick", (event) => event.stopPropagation());
  return button;
}

/**
 * The expanded details panel under a row: a preview card, a list of facts,
 * action buttons, and (for saved tabs) group chips plus a notes/tags editor.
 */
function makeDetails(record) {
  const details = makeElement("div", "tab-details");

  // Preview card: title, site and a clickable address.
  const preview = makeElement("div", "preview-card");
  preview.append(makeElement("strong", "", record.title));
  preview.append(makeElement("span", "", record.domain));
  const link = makeElement("a", "", record.url || "URL unavailable");
  link.href = record.url || "#";
  link.target = "_blank";          // open in a new tab
  link.rel = "noreferrer";         // do not pass this page's address to the site
  link.title = record.url || "";
  preview.append(link);
  details.append(preview);

  // Facts, as a "description list" (<dl>) of label (<dt>) / value (<dd>) pairs.
  const grid = makeElement("dl", "detail-grid");
  const addDetail = (label, value) => {
    grid.append(makeElement("dt", "", label), makeElement("dd", "", value));
  };
  if (record.recordType === "live") {
    addDetail(record.createdAtReliable ? "Opened" : "First seen", formatDate(record.createdAt));
    // Chrome counts tabs from 0, people count from 1, hence "+ 1".
    addDetail("Position", `Tab ${record.index + 1} in this window`);
    // Join only the states that apply, separated by " · ".
    addDetail("State", [record.pinned ? "Pinned" : null, record.audible ? "Playing audio" : null, record.discarded ? "Sleeping" : "Loaded"].filter(Boolean).join(" · "));
  } else {
    addDetail(record.createdAtReliable ? "Opened" : "First seen", formatDate(record.createdAt));
    addDetail("Saved", formatDate(record.savedAt));
    addDetail("Status", record.status === "done" ? "Done" : "To do");
  }
  details.append(grid);

  // Action buttons differ between live and saved tabs.
  const actions = makeElement("div", "detail-actions");
  if (record.recordType === "live") {
    actions.append(
      makeButton("Focus tab", "", () => focusLiveTab(record)),
      makeButton("Save", "", () => saveChromeTabs([record])),
      makeButton("Add to group", "", () => addRecordsToGroup([record]))
    );
  } else {
    actions.append(
      makeButton("Open", "", () => openSavedTab(record, "current")),
      makeButton("New window", "", () => openSavedTab(record, "new-window")),
      makeButton(record.status === "done" ? "Mark to do" : "Mark done", "", () => setSavedStatus([record.id], record.status === "done" ? "todo" : "done")),
      makeButton("Copy URL", "", () => copyUrl(record.url))
    );
  }
  details.append(actions);

  if (record.recordType === "saved") {
    // Chips naming each group this tab belongs to.
    const groups = model.state.groups.filter((group) => record.groupIds.includes(group.id));
    if (groups.length) {
      const chips = makeElement("div", "group-chips");
      groups.forEach((group) => chips.append(makeElement("span", "group-chip", group.name)));
      details.append(chips);
    }
    // Notes and tags editor.
    const editor = makeElement("div", "notes-editor");
    const notesLabel = makeElement("label", "", "Notes");
    const notes = makeElement("textarea");
    notes.value = record.notes || "";
    notes.placeholder = "Why did you save this?";
    notesLabel.append(notes);
    const tagsLabel = makeElement("label", "", "Tags (comma separated)");
    const tags = makeElement("input");
    tags.type = "text";
    tags.value = (record.tags || []).join(", ");
    tags.placeholder = "research, films, later";
    tagsLabel.append(tags);
    const save = makeButton("Save details", "mini-button", async () => {
      await updateSavedDetails(record.id, notes.value, tags.value);
    });
    editor.append(notesLabel, tagsLabel, save);
    details.append(editor);
  }
  return details;
}

/**
 * One row in the live or saved list: checkbox, icon, title, site, date and an
 * expand arrow. Click to expand, double-click to open, right-click for a menu.
 */
function makeTabItem(record) {
  const wrapper = makeElement("article", "tab-item");
  // data-key lets other code find this row again by its record key.
  wrapper.dataset.key = record.key;
  // classList.toggle(name, condition) adds the class when true, removes when false.
  wrapper.classList.toggle("selected", model.selected.has(record.key));
  wrapper.classList.toggle("expanded", model.expandedKey === record.key);
  wrapper.classList.toggle("done", record.status === "done");

  const main = makeElement("div", "tab-main");
  const checkbox = makeElement("input", "row-checkbox");
  checkbox.type = "checkbox";
  checkbox.checked = model.selected.has(record.key);
  checkbox.setAttribute("aria-label", `Select ${record.title}`);
  checkbox.addEventListener("change", () => toggleSelection(record.key, checkbox.checked));
  main.append(checkbox, makeFavicon(record));

  // Title line with optional "Pinned" / "Done" badges, then site and date.
  const copy = makeElement("div", "tab-copy");
  const titleLine = makeElement("div", "tab-title-line");
  titleLine.append(makeElement("div", "tab-title", record.title));
  if (record.pinned) titleLine.append(makeElement("span", "tiny-badge", "Pinned"));
  if (record.status === "done") titleLine.append(makeElement("span", "tiny-badge done", "Done"));
  const meta = makeElement("div", "tab-meta");
  meta.append(makeElement("span", "domain", record.domain));
  const dateValue = record.recordType === "saved" ? record.savedAt : record.createdAt;
  const datePrefix = record.recordType === "saved" ? "Saved" : (record.createdAtReliable ? "Opened" : "Seen");
  meta.append(makeElement("span", "date-label", `${datePrefix} ${formatShortDate(dateValue)}`));
  copy.append(titleLine, meta);
  main.append(copy);

  // The expand/collapse arrow. The SVG is fixed text (no user data), so
  // innerHTML is safe here.
  const expand = makeElement("button", "expand-button");
  expand.type = "button";
  expand.setAttribute("aria-label", model.expandedKey === record.key ? "Hide tab details" : "Show tab details");
  expand.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 9 5 5 5-5"/></svg>';
  expand.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleExpanded(record.key);
  });
  main.append(expand);

  // Clicking the row (but not a control inside it) expands it.
  main.addEventListener("click", (event) => {
    if (event.target.closest("input, button, a, textarea")) return;
    toggleExpanded(record.key);
  });
  // Double-click: go to a live tab, or open a saved one.
  main.addEventListener("dblclick", (event) => {
    if (event.target.closest("input, button, a, textarea")) return;
    if (record.recordType === "live") focusLiveTab(record).catch(showError);
    else openSavedTab(record, "current").catch(showError);
  });
  // Right-click: our own menu instead of the browser's.
  wrapper.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    showRecordContextMenu(record, event.clientX, event.clientY);
  });
  wrapper.append(main);
  if (model.expandedKey === record.key) wrapper.append(makeDetails(record));
  return wrapper;
}

/**
 * One card in the groups view: name, type, date, tab count, a strip of tab
 * icons, and buttons (view, restore, menu, and remove duplicates when needed).
 */
function makeGroupCard(group) {
  const card = makeElement("article", "group-card");
  const tabs = model.state.tabs.filter((tab) => tab.groupIds.includes(group.id));
  // How many icons do not fit in the preview strip.
  const hiddenTabCount = Math.max(0, tabs.length - GROUP_PREVIEW_LIMIT);
  const previewExpanded = hiddenTabCount > 0 && model.expandedGroupPreviews.has(group.id);
  const heading = makeElement("div", "group-heading");
  const title = makeElement("div", "group-title");
  title.append(makeElement("strong", "", group.name));
  // Readable names for each automatic-grouping rule. These used to be shown in
  // capitals by the stylesheet; now that text keeps its normal case, the raw
  // rule ids ("domain", "date") are swapped for friendlier words.
  const autoRuleNames = { domain: "by website", alphabetical: "alphabetical", date: "by date saved" };
  // Readable names for each group type. `??` falls back to the raw rule id if
  // a rule is ever added without a friendly name above.
  const typeNames = { manual: "Custom group", session: "Saved session", automatic: `Automatic · ${autoRuleNames[group.autoRule] ?? group.autoRule}` };
  title.append(makeElement("small", "", `${typeNames[group.type]} · ${formatDate(group.createdAt, false)}`));
  heading.append(title, makeElement("span", "group-count-badge", tabs.length));
  card.append(heading);

  // Icon preview strip: the first few tabs, or all of them when expanded.
  const preview = makeElement("div", "group-preview");
  preview.classList.toggle("is-expanded", previewExpanded);
  const previewTabs = previewExpanded ? tabs : tabs.slice(0, GROUP_PREVIEW_LIMIT);
  previewTabs.forEach((tab) => preview.append(makeGroupPreviewTab(group, tab)));
  if (tabs.length === 0) preview.append(makeElement("span", "more-tabs", "No tabs in this group"));
  else if (hiddenTabCount > 0) {
    // "+N more" / "hide N tabs" toggle.
    const toggle = makeButton(
      previewExpanded ? `Hide ${hiddenTabCount} tabs` : `+${hiddenTabCount} more`,
      "more-tabs group-preview-toggle",
      () => {
        if (previewExpanded) model.expandedGroupPreviews.delete(group.id);
        else model.expandedGroupPreviews.add(group.id);
        render();
      }
    );
    toggle.setAttribute("aria-expanded", String(previewExpanded));
    toggle.setAttribute(
      "aria-label",
      previewExpanded
        ? `Hide ${hiddenTabCount} additional tabs in ${group.name}`
        : `Show ${hiddenTabCount} additional tabs in ${group.name}`
    );
    preview.append(toggle);
  }
  // Clicking empty space in an expanded strip collapses it again.
  preview.addEventListener("click", (event) => {
    if (!previewExpanded || event.target.closest(".group-preview-tab")) return;
    model.expandedGroupPreviews.delete(group.id);
    render();
  });
  preview.addEventListener("dblclick", (event) => event.stopPropagation());
  card.append(preview);

  const actions = makeElement("div", "group-actions");
  actions.append(
    makeButton("View Saved Tab Group", "mini-button", () => viewGroup(group.id)),
    makeButton("Restore", "mini-button", () => restoreGroup(group, "current")),
    makeButton("•••", "mini-button", (event) => {
      // Open the group menu just below the button, lined up with its right edge.
      const rect = event.currentTarget.getBoundingClientRect();
      showGroupContextMenu(group, rect.right - GROUP_MENU_WIDTH_PX, rect.bottom + GROUP_MENU_GAP_PX);
    })
  );
  // Remove duplicates: only shown when this group really contains repeated
  // links, and labelled with how many extra copies would be deleted.
  const duplicateCount = ETM.countGroupDuplicates(model.state, group.id);
  if (duplicateCount > 0) {
    const duplicateLabel = `Remove ${duplicateCount} duplicate${duplicateCount === 1 ? "" : "s"}`;
    const dedupeButton = makeButton(duplicateLabel, "mini-button dedupe-button", () => {
      removeDuplicatesFromGroup(group).catch(showError);
    });
    dedupeButton.setAttribute("aria-label", `${duplicateLabel} from ${group.name}`);
    actions.append(dedupeButton);
  }
  card.append(actions);
  // Double-clicking the card (not a button) restores the whole group.
  card.addEventListener("dblclick", (event) => {
    if (event.target.closest("button")) return;
    restoreGroup(group, "current").catch(showError);
  });
  card.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    showGroupContextMenu(group, event.clientX, event.clientY);
  });
  return card;
}

/** The title, message and optional button text for an empty view. */
function emptyCopy() {
  if (model.search) {
    return { title: "No Matches", message: "Try a different title, website, URL, note or tag.", action: null };
  }
  if (model.view === "live") {
    return { title: "No Tabs in This Window", message: "Open a page and it will appear here automatically.", action: null };
  }
  if (model.view === "saved" && getActiveGroup()) {
    return { title: "This Group Is Empty", message: "Add saved or current tabs to this group whenever you need them.", action: "Show all saved tabs" };
  }
  if (model.view === "saved") {
    return { title: "No Saved Tabs Yet", message: "Save this window or individual tabs to keep them available after they are closed.", action: "View current tabs" };
  }
  return { title: "No Groups Yet", message: "Save a session, make a custom group, or automatically organise your saved tabs.", action: model.state.tabs.length ? "Auto-group saved tabs" : "View current tabs" };
}

/**
 * Redraws the whole list from the model. Called after nearly every change.
 */
function render() {
  elements["loading-state"].hidden = true;
  const items = filteredItems();
  model.visibleKeys = model.view === "groups" ? [] : items.map((item) => item.key);
  // Drop selections that belong to the other list (live vs saved).
  for (const key of [...model.selected]) {
    const expectedPrefix = model.view === "live" ? "live:" : "saved:";
    if (!key.startsWith(expectedPrefix)) model.selected.delete(key);
  }
  updateHeader(items);
  updateFilters();
  // Remove the old rows and add fresh ones.
  elements["item-list"].replaceChildren();
  if (model.view === "groups") items.forEach((group) => elements["item-list"].append(makeGroupCard(group)));
  else items.forEach((record) => elements["item-list"].append(makeTabItem(record)));

  // Show the "empty" message when there is nothing to list.
  const empty = items.length === 0;
  elements["empty-state"].hidden = !empty;
  if (empty) {
    const copy = emptyCopy();
    elements["empty-title"].textContent = copy.title;
    elements["empty-message"].textContent = copy.message;
    elements["empty-action"].hidden = !copy.action;
    elements["empty-action"].textContent = copy.action || "";
  }
  renderSelectionBar();
  // Restore the scroll position once the browser has laid out the new rows
  // (requestAnimationFrame runs just before the next screen repaint).
  if (model.pendingScrollRestore) {
    model.pendingScrollRestore = false;
    requestAnimationFrame(() => {
      elements.content.scrollTop = model.scrollPositions[model.view] || 0;
    });
  }
}

/** Opens a row's details, or closes them if already open, and scrolls them into view. */
function toggleExpanded(key) {
  model.expandedKey = model.expandedKey === key ? null : key;
  render();
  scheduleUiStateSave();
  if (model.expandedKey) {
    requestAnimationFrame(() => document.querySelector(`[data-key="${key}"]`)?.scrollIntoView({ block: "nearest" }));
  }
}

/** Ticks or unticks a row. */
function toggleSelection(key, selected) {
  if (selected) model.selected.add(key);
  else model.selected.delete(key);
  render();
}

/** The records whose checkboxes are ticked, in the current view. */
function selectedRecords() {
  if (model.view === "live") {
    return model.liveTabs.map(liveRecord).filter((record) => model.selected.has(record.key));
  }
  return model.state.tabs.map(savedRecord).filter((record) => model.selected.has(record.key));
}

/** Shows the bar of bulk actions while any rows are ticked. */
function renderSelectionBar() {
  const count = model.selected.size;
  elements["selection-bar"].hidden = count === 0 || model.view === "groups";
  elements["selection-count"].textContent = String(count);
  elements["selection-actions"].replaceChildren();
  if (!count) return;
  const addAction = (text, handler) => elements["selection-actions"].append(makeButton(text, "", handler));
  if (model.view === "live") {
    addAction("Save", () => saveChromeTabs(selectedRecords()));
    addAction("Add to Group", () => addRecordsToGroup(selectedRecords()));
    addAction("Save & close", () => saveSelectedAndClose(selectedRecords()));
  } else {
    addAction("Open Tab", () => openManySaved(selectedRecords()));
    addAction("Add to Group", () => addRecordsToGroup(selectedRecords()));
    addAction("Mark Done", () => setSavedStatus(selectedRecords().map((tab) => tab.id), "done"));
    addAction("Remove Tab", () => deleteSavedTabs(selectedRecords().map((tab) => tab.id)));
  }
}

// ===========================================================================
// 6. Changing saved data safely, and dialogs
// ===========================================================================

/**
 * Turns a state into text for comparison, ignoring `updatedAt` (which always
 * changes), so we can tell whether a change actually changed anything.
 */
function normalizeComparableState(state) {
  const copy = ETM.clone(state);
  copy.updatedAt = "";
  return JSON.stringify(copy);
}

/**
 * The one safe way to change the saved library. Changes are queued so they
 * run one at a time and never overwrite each other.
 *
 * @param {string} label - Describes the change in the undo history.
 * @param {Function} mutator - Receives a copy of the state and changes it in place.
 * @param {object} options - { history: false } to skip the undo snapshot.
 */
function mutateState(label, mutator, options = {}) {
  const run = stateMutationQueue.then(() => performStateMutation(label, mutator, options));
  // Keep the queue usable even if this change fails.
  stateMutationQueue = run.catch(() => {});
  return run;
}

/** Does the work for mutateState(): load, change, check, snapshot, save, redraw. */
async function performStateMutation(label, mutator, { history = true } = {}) {
  // Always start from the latest stored copy, not a possibly stale one in memory.
  const previous = await ETM.loadState();
  const next = ETM.clone(previous);
  await mutator(next);
  const sanitized = ETM.sanitizeState(next);
  // Nothing really changed: skip saving and history.
  if (normalizeComparableState(previous) === normalizeComparableState(sanitized)) return previous;
  if (history) await ETM.addHistorySnapshot(label, previous);
  model.state = await ETM.saveState(sanitized);
  model.history = await ETM.loadHistory();
  applyTheme();
  render();
  return model.state;
}

/** A default name for a saved session, e.g. "Session — 25 Nov, 22:46". */
function defaultSessionName() {
  return `Session — ${new Intl.DateTimeFormat(undefined, {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit"
  }).format(new Date())}`;
}

/**
 * Shows the text-input dialog and waits for the answer.
 * Resolves to the typed (trimmed) text, or null if cancelled.
 * (`{ title, message = "" ... }` unpacks named options, with defaults.)
 */
function showPrompt({ title, message = "", label = "Name", value = "", submit = "Save" }) {
  elements["prompt-title"].textContent = title;
  elements["prompt-message"].textContent = message;
  elements["prompt-label"].textContent = label;
  elements["prompt-input"].value = value;
  elements["prompt-submit"].textContent = submit;
  // returnValue becomes "default" only if the submit button closes the dialog.
  elements["prompt-dialog"].returnValue = "cancel";
  elements["prompt-dialog"].showModal();
  // Select the suggested text so typing replaces it.
  setTimeout(() => elements["prompt-input"].select(), PROMPT_SELECT_DELAY_MS);
  return new Promise((resolve) => {
    elements["prompt-dialog"].addEventListener("close", () => {
      const accepted = elements["prompt-dialog"].returnValue === "default";
      resolve(accepted ? elements["prompt-input"].value.trim() : null);
    }, { once: true });
  });
}

/**
 * Shows the yes/no dialog and waits. Resolves to true if confirmed.
 * `danger` makes the confirm button red.
 */
function showConfirm({ title, message, submit = "Continue", danger = true }) {
  elements["confirm-title"].textContent = title;
  elements["confirm-message"].textContent = message;
  elements["confirm-submit"].textContent = submit;
  elements["confirm-submit"].className = `button ${danger ? "danger" : "primary"}`;
  elements["confirm-dialog"].returnValue = "cancel";
  elements["confirm-dialog"].showModal();
  return new Promise((resolve) => {
    elements["confirm-dialog"].addEventListener("close", () => {
      resolve(elements["confirm-dialog"].returnValue === "default");
    }, { once: true });
  });
}

/**
 * Shows the "choose or create a group" dialog and waits.
 * Resolves to { newName } for a new group, { groupId } for an existing one,
 * or null if cancelled or nothing was chosen.
 */
function showGroupChooser() {
  elements["group-select"].replaceChildren();
  if (model.state.groups.length) {
    const prompt = makeElement("option", "", "Choose a Group…");
    prompt.value = "";
    elements["group-select"].append(prompt);
    // List groups alphabetically (a copy is sorted, not the saved list itself).
    [...model.state.groups]
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
      .forEach((group) => {
        const option = makeElement("option", "", group.name);
        option.value = group.id;
        elements["group-select"].append(option);
      });
  } else {
    const option = makeElement("option", "", "No Groups Created Yet");
    option.value = "";
    elements["group-select"].append(option);
  }
  elements["new-group-input"].value = "";
  elements["group-dialog"].returnValue = "cancel";
  elements["group-dialog"].showModal();
  return new Promise((resolve) => {
    elements["group-dialog"].addEventListener("close", () => {
      if (elements["group-dialog"].returnValue !== "default") return resolve(null);
      // A typed new name wins over a picked existing group.
      const newName = elements["new-group-input"].value.trim();
      const groupId = elements["group-select"].value;
      resolve(newName ? { newName } : groupId ? { groupId } : null);
    }, { once: true });
  });
}

// ===========================================================================
// 7. Actions
// ===========================================================================

/**
 * "Save session" / "Save & close" buttons: asks for a name, then saves every
 * tab in this window as one group (and closes them if closeAfter is true).
 */
async function saveSession(closeAfter) {
  if (!model.liveTabs.length) return showToast("There are no tabs to save.", "error");
  const name = await showPrompt({
    title: closeAfter ? "Save and Clear This Window" : "Save This Tab Session",
    message: closeAfter
      ? "The tabs will remain safely stored here after their browser tabs are closed."
      : "All current tabs will be kept together as one restorable group.",
    label: "Session name",
    value: defaultSessionName(),
    submit: closeAfter ? "Save & close" : "Save session"
  });
  // Cancelled or left blank.
  if (!name) return;
  await saveChromeTabs(model.liveTabs.map(liveRecord), {
    groupName: name,
    groupType: "session",
    closeAfter
  });
}

/**
 * Saves live tabs into the library.
 *
 * @param {Array} records - Live records to save.
 * @param {object} options
 *   - groupName: create a new group with this name and put the tabs in it;
 *   - groupType: that new group's type ("manual" or "session");
 *   - groupId: or add the tabs to this existing group;
 *   - closeAfter: close the browser tabs once saved.
 * The "duplicate policy" setting decides what happens to links already saved.
 */
async function saveChromeTabs(records, options = {}) {
  // Only real live tabs with an address, and never our own pages.
  const liveRecords = records.filter((record) => record.recordType === "live" && record.url && !ownExtensionPage(record.url));
  if (!liveRecords.length) return showToast("No usable tabs were selected.", "error");
  let savedCount = 0;
  let groupId = options.groupId || null;
  await mutateState("Before saving tabs", (state) => {
    // Create the new group first, if one was asked for.
    if (options.groupName) {
      const groupName = ETM.uniqueGroupName(state.groups, options.groupName);
      const group = ETM.createGroup(groupName, {
        type: options.groupType || "manual",
        sortMode: state.settings.sortMode,
        sortDirection: state.settings.sortDirection
      });
      state.groups.push(group);
      groupId = group.id;
    }
    for (const record of liveRecords) {
      const metadata = metadataForChromeTab(record);
      const candidate = ETM.tabRecordFromChrome(record, metadata);
      if (!candidate) continue;
      // Is this address already saved?
      const existing = state.tabs.find((tab) => ETM.normalizeUrl(tab.url) === ETM.normalizeUrl(candidate.url));
      let target = candidate;
      if (existing && state.settings.duplicatePolicy !== "keep") {
        // "skip" or "replace": reuse the existing record instead of adding a copy.
        target = existing;
        if (state.settings.duplicatePolicy === "replace") {
          // Refresh the existing record's details from the live tab, keeping
          // its notes, tags, status and groups.
          target.title = candidate.title;
          target.url = candidate.url;
          target.domain = candidate.domain;
          target.favIconUrl = candidate.favIconUrl;
          target.createdAt = candidate.createdAt;
          target.createdAtReliable = candidate.createdAtReliable;
          target.savedAt = candidate.savedAt;
          target.originalIndex = candidate.originalIndex;
          target.originalWindowId = candidate.originalWindowId;
          target.pinned = candidate.pinned;
        }
      } else {
        // New link (or policy "keep"): add it.
        state.tabs.push(candidate);
      }
      if (groupId && !target.groupIds.includes(groupId)) target.groupIds.push(groupId);
      savedCount += 1;
    }
  }, { history: false });

  model.selected.clear();
  if (options.closeAfter) await closeLiveRecords(liveRecords);
  const groupText = options.groupName ? ` in “${options.groupName}”` : "";
  showToast(`${savedCount} tab${savedCount === 1 ? "" : "s"} saved${groupText}.`);
  scheduleLoad(RELOAD_AFTER_SAVE_DELAY_MS);
}

/**
 * Closes the browser tabs for these live records. Pinned tabs stay open
 * unless the "close pinned tabs" setting is on. If every tab in the window
 * would close, a new blank tab is opened first so the window stays open.
 */
async function closeLiveRecords(records) {
  const closable = records.filter((record) => !record.pinned || model.state.settings.closePinned);
  const protectedCount = records.length - closable.length;
  if (!closable.length) {
    showToast("Pinned tabs were saved but left open. Enable closing pinned tabs in Settings to include them.");
    return;
  }
  const current = (await queryTabs({ currentWindow: true })).filter((tab) => !ownExtensionPage(tab.url || tab.pendingUrl));
  const closingIds = new Set(closable.map((record) => record.liveTabId));
  const remaining = current.filter((tab) => !closingIds.has(tab.id));
  if (remaining.length === 0) await createTab({ active: true });
  await removeTabs([...closingIds]);
  if (protectedCount) showToast(`${protectedCount} pinned tab${protectedCount === 1 ? " was" : "s were"} saved and left open.`);
}

/** Bulk "Save & close": asks for a group name, saves the ticked tabs, closes them. */
async function saveSelectedAndClose(records) {
  const name = await showPrompt({
    title: "Save Selected Tabs",
    message: "The selected tabs will be stored together, then closed where allowed.",
    label: "Group name",
    value: defaultSessionName(),
    submit: "Save & close"
  });
  if (!name) return;
  await saveChromeTabs(records, { groupName: name, groupType: "session", closeAfter: true });
}

/**
 * Adds records to a group chosen (or created) in the group dialog.
 * Live tabs are saved first; saved tabs just gain the group.
 */
async function addRecordsToGroup(records) {
  if (!records.length) return;
  const choice = await showGroupChooser();
  if (!choice) return;
  if (records[0].recordType === "live") {
    await saveChromeTabs(records, choice.newName
      ? { groupName: choice.newName, groupType: "manual" }
      : { groupId: choice.groupId });
    return;
  }
  let assignedName = "group";
  await mutateState("Before adding tabs to a group", (state) => {
    let group = choice.groupId ? state.groups.find((item) => item.id === choice.groupId) : null;
    if (!group && choice.newName) {
      group = ETM.createGroup(ETM.uniqueGroupName(state.groups, choice.newName), { type: "manual" });
      state.groups.push(group);
    }
    if (!group) return;
    assignedName = group.name;
    const ids = new Set(records.map((record) => record.id));
    state.tabs.forEach((tab) => {
      if (ids.has(tab.id) && !tab.groupIds.includes(group.id)) tab.groupIds.push(group.id);
    });
  });
  model.selected.clear();
  showToast(`${records.length} tab${records.length === 1 ? "" : "s"} added to “${assignedName}”.`);
}

/** Switches the browser to a live tab (and brings its window to the front). */
async function focusLiveTab(record) {
  await updateTab(record.liveTabId, { active: true });
  if (Number.isFinite(record.windowId)) await updateWindow(record.windowId, { focused: true });
}

/**
 * Returns the address if it is safe to open; throws an error for empty,
 * "javascript:" or "data:" addresses (which could run code).
 */
function safeOpenUrl(url) {
  const value = String(url || "").trim();
  if (!value || /^javascript:/i.test(value) || /^data:/i.test(value)) {
    throw new Error("This page cannot be reopened safely.");
  }
  return value;
}

/** Address of a placeholder page (deferred.html) that will load `record` later. */
function deferredTabUrl(record) {
  const params = new URLSearchParams();
  params.set("target", safeOpenUrl(record.url));
  params.set("title", String(record.title || record.url || "Saved tab").trim().slice(0, MAX_DEFERRED_TITLE_LENGTH));
  return `${DEFERRED_URL}?${params.toString()}`;
}

/** Address of the "N saved tabs are waiting" landing page for a restored window. */
function deferredLandingUrl(groupName, count) {
  const params = new URLSearchParams({
    mode: "landing",
    title: `${groupName || "Saved Group"} Ready`,
    count: String(count)
  });
  return `${DEFERRED_URL}?${params.toString()}`;
}

/**
 * The real address a tab stands for: for a placeholder tab this is its
 * "target" value, otherwise simply the tab's address. Used to avoid opening
 * a page that is already open (even as a placeholder).
 */
function restorableUrlForTab(tab) {
  const candidate = String(tab?.pendingUrl || tab?.url || "");
  if (!candidate.startsWith(`${DEFERRED_URL}?`)) return candidate;
  try {
    return new URL(candidate).searchParams.get("target") || candidate;
  } catch {
    return candidate;
  }
}

/**
 * Opens one saved tab, either in a new window or in this window. In this
 * window, if it is already open we just switch to it.
 *
 * @param {object} record - The saved record.
 * @param {string} destination - "new-window" or "current".
 */
async function openSavedTab(record, destination) {
  const url = safeOpenUrl(record.url);
  if (destination === "new-window") {
    await createWindow({ url, focused: true });
  } else {
    const currentTabs = await queryTabs({ currentWindow: true });
    const existing = currentTabs.find((tab) => ETM.normalizeUrl(restorableUrlForTab(tab)) === ETM.normalizeUrl(url));
    if (existing) await updateTab(existing.id, { active: true });
    else await createTab({ url, active: !model.state.settings.restoreInBackground });
  }
  // Remember when it was last opened (no undo snapshot for this).
  await mutateState("Record tab opening", (state) => {
    const target = state.tabs.find((tab) => tab.id === record.id);
    if (target) target.lastOpenedAt = ETM.nowIso();
  }, { history: false });
}

/**
 * Opens many saved tabs as lightweight placeholders (see deferred.js), so
 * they do not all load at once. Pages already open, and unsafe addresses,
 * are skipped.
 *
 * @param {Array} records - Saved records to open.
 * @param {object} options - windowId: open in this window instead of the
 *   current one; announce: false to skip the toast.
 * @returns {Promise<{opened: number, skipped: number}>}
 */
async function openManySaved(records, options = {}) {
  if (!records.length) return { opened: 0, skipped: 0 };
  const windowId = Number.isFinite(options.windowId) ? options.windowId : null;
  const currentTabs = await queryTabs(windowId === null ? { currentWindow: true } : { windowId });
  // Addresses already open in the window.
  const existingUrls = new Set(currentTabs
    .map((tab) => ETM.normalizeUrl(restorableUrlForTab(tab)))
    .filter(Boolean));
  // Work out which records still need opening.
  const toOpen = [];
  for (const record of records) {
    try {
      const url = safeOpenUrl(record.url);
      const normalized = ETM.normalizeUrl(url);
      if (!normalized || existingUrls.has(normalized)) continue;
      // Also prevents opening the same address twice from this list.
      existingUrls.add(normalized);
      toOpen.push({ ...record, url });
    } catch {
      // Invalid and restricted URLs do not prevent the rest of the group from restoring.
    }
  }

  // Create the placeholder tabs one by one, in the background.
  let opened = 0;
  for (const record of toOpen) {
    try {
      const createOptions = { url: deferredTabUrl(record), active: false };
      if (windowId !== null) createOptions.windowId = windowId;
      await createTab(createOptions);
      opened += 1;
    } catch {
      // Continue creating the remaining lightweight placeholders.
    }
  }

  model.selected.clear();
  const skipped = records.length - opened;
  if (options.announce !== false) {
    showToast(`${opened} tab${opened === 1 ? " is" : "s are"} ready; select each tab to load it${skipped ? "; existing or invalid tabs were skipped" : ""}.`);
  }
  render();
  return { opened, skipped };
}

/**
 * Restores every tab in a group, in this window or a new one.
 * A new window starts with a landing page, then gets the placeholders.
 */
async function restoreGroup(group, destination) {
  const records = model.state.tabs.filter((tab) => tab.groupIds.includes(group.id));
  if (!records.length) return showToast("This group has no tabs to restore.", "error");
  if (destination === "new-window") {
    // Keep only records whose address is safe to open.
    const restorable = records.map(savedRecord).filter((record) => {
      try { safeOpenUrl(record.url); return true; } catch { return false; }
    });
    if (!restorable.length) return showToast("This group has no restorable URLs.", "error");
    const restoredWindow = await createWindow({
      url: deferredLandingUrl(group.name, restorable.length),
      focused: true
    });
    if (!Number.isFinite(restoredWindow?.id)) throw new Error("The new browser window could not be created.");
    const result = await openManySaved(restorable, { windowId: restoredWindow.id, announce: false });
    showToast(`${result.opened} tab${result.opened === 1 ? " is" : "s are"} ready in the new window; select each tab to load it.`);
  } else {
    await openManySaved(records.map(savedRecord));
  }
  // Record when each tab in the group was last opened.
  await mutateState("Record group restore", (state) => {
    const ids = new Set(records.map((record) => record.id));
    state.tabs.forEach((tab) => {
      if (ids.has(tab.id)) tab.lastOpenedAt = ETM.nowIso();
    });
  }, { history: false });
}

/** Marks saved tabs as "done" or "todo". */
async function setSavedStatus(ids, status) {
  const wanted = new Set(ids);
  await mutateState(`Before marking ${ids.length} tab${ids.length === 1 ? "" : "s"} ${status === "done" ? "done" : "to do"}`, (state) => {
    state.tabs.forEach((tab) => {
      if (wanted.has(tab.id)) tab.status = status;
    });
  });
  model.selected.clear();
  showToast(`${ids.length} tab${ids.length === 1 ? "" : "s"} marked ${status === "done" ? "done" : "to do"}.`);
}

/** Saves the notes text and comma-separated tags typed in a saved tab's details. */
async function updateSavedDetails(id, notes, tagsText) {
  await mutateState("Before editing tab details", (state) => {
    const tab = state.tabs.find((item) => item.id === id);
    if (!tab) return;
    tab.notes = notes.trim();
    // Split on commas, trim, drop empty tags and repeats.
    tab.tags = [...new Set(tagsText.split(",").map((tag) => tag.trim()).filter(Boolean))];
  });
  showToast("Notes and tags saved.");
}

/** Deletes saved tabs from the library after confirmation (undoable). */
async function deleteSavedTabs(ids) {
  const confirmed = await showConfirm({
    title: `Delete ${ids.length} Saved Tab${ids.length === 1 ? "" : "s"}?`,
    message: "The browser tabs will not be affected. You can restore this change from local history.",
    submit: "Delete"
  });
  if (!confirmed) return;
  const wanted = new Set(ids);
  await mutateState(`Before deleting ${ids.length} saved tab${ids.length === 1 ? "" : "s"}`, (state) => {
    state.tabs = state.tabs.filter((tab) => !wanted.has(tab.id));
  });
  model.selected.clear();
  // If the open details belonged to a deleted tab, close them.
  if (model.expandedKey && ids.some((id) => model.expandedKey === `saved:${id}`)) model.expandedKey = null;
  showToast(`${ids.length} saved tab${ids.length === 1 ? "" : "s"} deleted.`);
}

/**
 * Closes one live tab from its menu. Pinned tabs are protected (unless the
 * setting allows), and an unsaved tab asks for confirmation first.
 */
async function closeOneLive(record) {
  if (record.pinned && !model.state.settings.closePinned) {
    return showToast("This pinned tab is protected. Change the pinned-tab setting to close it.", "error");
  }
  const saved = model.state.tabs.some((tab) => ETM.normalizeUrl(tab.url) === ETM.normalizeUrl(record.url));
  if (!saved) {
    const confirmed = await showConfirm({
      title: "Close Without Saving?",
      message: "This tab is not in your saved list. Closing it will remove it from the browser.",
      submit: "Close tab"
    });
    if (!confirmed) return;
  }
  await closeLiveRecords([record]);
}

/** Copies an address to the clipboard. */
async function copyUrl(url) {
  await navigator.clipboard.writeText(url);
  showToast("URL copied.");
}

/**
 * Asks which automatic rule to use (site, letter or month) and groups the
 * given saved tabs (or all of them) by it.
 */
async function autoGroup(ids = null) {
  if (!model.state.tabs.length) return showToast("Save some tabs before creating automatic groups.", "error");
  elements["auto-message"].textContent = ids?.length
    ? `Create groups from ${ids.length} selected saved tab${ids.length === 1 ? "" : "s"}.`
    : "Create useful groups from all saved tabs.";
  elements["auto-dialog"].returnValue = "cancel";
  elements["auto-dialog"].showModal();
  // Wait for the dialog to close, then read the chosen radio button.
  const rule = await new Promise((resolve) => {
    elements["auto-dialog"].addEventListener("close", () => {
      if (elements["auto-dialog"].returnValue !== "default") return resolve(null);
      resolve(new FormData(elements["auto-form"]).get("auto-rule"));
    }, { once: true });
  });
  if (!rule) return;
  await mutateState("Before automatic grouping", (state) => {
    const grouped = ETM.applyAutomaticGrouping(state, ids, rule);
    // Copy the result's fields onto `state` (mutateState changes it in place).
    Object.assign(state, grouped);
  });
  model.selected.clear();
  showToast("Automatic groups created.");
}

/**
 * Switches to the saved view filtered to one group. If tabId is given, that
 * tab is expanded, scrolled to and focused.
 */
async function viewGroup(groupId, tabId = null) {
  // Make sure the requested tab is not hidden by the to-do/done filter.
  if (tabId && model.state.settings.statusFilter !== "all") {
    await mutateState("Show selected saved tab", (state) => {
      state.settings.statusFilter = "all";
    }, { history: false });
  }
  prepareViewChange();
  model.view = "saved";
  model.scrollPositions.saved = 0;
  model.activeGroupId = groupId;
  model.selected.clear();
  model.expandedKey = tabId ? `saved:${tabId}` : null;
  elements["search-input"].value = "";
  model.search = "";
  render();
  if (tabId) {
    requestAnimationFrame(() => {
      const key = `saved:${tabId}`;
      const target = [...elements["item-list"].children].find((item) => item.dataset.key === key);
      if (!target) return;
      // tabIndex -1 lets the row take keyboard focus temporarily.
      target.tabIndex = -1;
      target.scrollIntoView({ block: "center" });
      target.focus({ preventScroll: true });
      target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
    });
  }
  scheduleUiStateSave();
}

/** Renames a group (keeping names unique). */
async function renameGroup(group) {
  const name = await showPrompt({
    title: "Rename Group",
    message: "The tabs inside this group will stay unchanged.",
    label: "Group name",
    value: group.name,
    submit: "Rename"
  });
  if (!name || name === group.name) return;
  await mutateState("Before renaming a group", (state) => {
    const target = state.groups.find((item) => item.id === group.id);
    // Compare against the other groups only, so the group does not clash with itself.
    if (target) target.name = ETM.uniqueGroupName(state.groups.filter((item) => item.id !== group.id), name);
  });
  showToast("Group renamed.");
}

/** Deletes a group after confirmation; its tabs stay saved. */
async function deleteGroup(group) {
  const count = model.state.tabs.filter((tab) => tab.groupIds.includes(group.id)).length;
  const confirmed = await showConfirm({
    title: `Delete “${group.name}”?`,
    message: `${count} tab${count === 1 ? "" : "s"} will remain in Saved; only the group itself will be removed.`,
    submit: "Delete group"
  });
  if (!confirmed) return;
  await mutateState("Before deleting a group", (state) => {
    state.groups = state.groups.filter((item) => item.id !== group.id);
    // Remove the group from every tab that belonged to it.
    state.tabs.forEach((tab) => {
      tab.groupIds = tab.groupIds.filter((id) => id !== group.id);
    });
  });
  if (model.activeGroupId === group.id) model.activeGroupId = null;
  showToast("Group deleted; its tabs remain saved.");
}

// Removes duplicate links from one saved group.
// Within the group, tabs whose URLs match are merged into a single record:
// the copy saved first is kept, it picks up the other copies' notes, tags,
// done status and group memberships, and the extra copies are deleted from
// the library. The person is asked to confirm first, and a local history
// snapshot is taken so the toolbar's Undo can bring everything back.
async function removeDuplicatesFromGroup(group) {
  // Count against the latest stored state so the number in the prompt is right.
  const latestState = await ETM.loadState();
  const duplicateCount = ETM.countGroupDuplicates(latestState, group.id);
  if (duplicateCount === 0) {
    return showToast(`“${group.name}” has no duplicate links.`);
  }

  // "Copy" or "Copies" (Title Case, because it appears in the dialog heading).
  const copyWordTitleCase = duplicateCount === 1 ? "Copy" : "Copies";
  const confirmed = await showConfirm({
    title: `Remove ${duplicateCount} Duplicate ${copyWordTitleCase} from “${group.name}”?`,
    message: "One copy of each link is kept, with the notes, tags, groups and done status of the others merged into it. You can undo this from local history.",
    submit: "Remove duplicates"
  });
  if (!confirmed) return;

  // Number of records actually deleted, filled in inside the mutation.
  let removedCount = 0;
  await mutateState(`Before removing duplicates from “${group.name}”`, (state) => {
    const result = ETM.removeGroupDuplicates(state, group.id);
    removedCount = result.removedCount;
    // mutateState expects the state object to be changed in place.
    Object.assign(state, result.state);
  });

  // Forget selections and the expanded row in case they pointed at a deleted copy.
  model.selected.clear();
  model.expandedKey = null;
  showToast(`${removedCount} duplicate ${removedCount === 1 ? "copy" : "copies"} removed from “${group.name}”.`);
}

// ---------------------------------------------------------------------------
// Opening, closing and switching between the side panel and expanded view
// ---------------------------------------------------------------------------

/** Hides the "more" menu and the right-click menu. */
function hideMenus() {
  elements["more-menu"].hidden = true;
  elements["context-menu"].hidden = true;
  elements["more-button"].setAttribute("aria-expanded", "false");
}

/** Closes the side panel (or this page, if the browser cannot close panels). */
async function closeSidePanel() {
  hideMenus();
  await saveUiState();
  const currentTabs = await queryTabs({ currentWindow: true });
  const windowId = currentTabs.find((tab) => Number.isFinite(tab.windowId))?.windowId;
  if (typeof chrome.sidePanel?.close === "function" && Number.isFinite(windowId)) {
    await chrome.sidePanel.close({ windowId });
    return;
  }
  window.close();
}

/**
 * Opens the expanded view in a tab (switching to it if already open) and
 * closes the side panel.
 */
async function openExpandedView() {
  hideMenus();
  await saveUiState();
  const currentTabs = await queryTabs({ currentWindow: true });
  const existing = currentTabs.find((tab) => (tab.url || tab.pendingUrl) === EXPANDED_URL);
  if (Number.isFinite(existing?.id)) {
    await updateTab(existing.id, { active: true });
  } else {
    await createTab({ url: EXPANDED_URL, active: true });
  }
  const windowId = Number.isFinite(model.windowId)
    ? model.windowId
    : currentTabs.find((tab) => Number.isFinite(tab.windowId))?.windowId;
  if (typeof chrome.sidePanel?.close === "function" && Number.isFinite(windowId)) {
    await chrome.sidePanel.close({ windowId });
  }
}

/**
 * Closes the expanded-view tab. If it is the window's only tab, a blank tab
 * is opened first so the window does not close.
 */
async function removeExpandedTabSafely() {
  const currentTab = await getCurrentTab();
  if (!Number.isFinite(currentTab?.id)) {
    window.close();
    return;
  }
  const currentTabs = await queryTabs({ currentWindow: true });
  if (!currentTabs.some((tab) => tab.id !== currentTab.id)) {
    await createTab({ active: false });
  }
  await removeTabs([currentTab.id]);
}

/** From the expanded view: open the side panel, then close this tab. */
async function returnToSidePanel() {
  hideMenus();
  if (typeof chrome.sidePanel?.open !== "function" || !Number.isFinite(model.windowId)) {
    throw new Error("The side panel could not be opened in this browser window.");
  }
  // Start both at once. Chrome only lets the panel open straight after a
  // click, so we must not wait for the save to finish before opening it.
  const saving = saveUiState();
  const opening = chrome.sidePanel.open({ windowId: model.windowId });
  await Promise.all([saving, opening]);
  await removeExpandedTabSafely();
}

/** The "Close" menu command: closes the side panel or the expanded tab. */
async function closeCurrentView() {
  if (DISPLAY_MODE !== "expanded") return closeSidePanel();
  hideMenus();
  await saveUiState();
  await removeExpandedTabSafely();
}

// ===========================================================================
// 8. Context menus, export/import, settings, history and sorting
// ===========================================================================

/**
 * Shows the right-click menu at (x, y), nudged so it stays fully inside the
 * window with a small margin from every edge.
 */
function positionContextMenu(x, y) {
  const menu = elements["context-menu"];
  // Show it first so its size can be measured.
  menu.hidden = false;
  menu.style.left = `${Math.max(MENU_EDGE_MARGIN_PX, Math.min(x, window.innerWidth - menu.offsetWidth - MENU_EDGE_MARGIN_PX))}px`;
  menu.style.top = `${Math.max(MENU_EDGE_MARGIN_PX, Math.min(y, window.innerHeight - menu.offsetHeight - MENU_EDGE_MARGIN_PX))}px`;
}

/** One menu entry. `danger` styles it red (for deleting/closing). */
function contextAction(label, handler, danger = false) {
  const button = makeButton(label, danger ? "danger-item" : "", async () => {
    hideMenus();
    await handler();
  });
  button.setAttribute("role", "menuitem");
  return button;
}

/** A dividing line between menu entries. */
function contextDivider() {
  return document.createElement("hr");
}

/** Builds and shows the right-click menu for a live or saved tab row. */
function showRecordContextMenu(record, x, y) {
  hideMenus();
  const menu = elements["context-menu"];
  menu.replaceChildren();
  if (record.recordType === "live") {
    menu.append(
      contextAction("Focus tab", () => focusLiveTab(record)),
      contextAction("Save tab", () => saveChromeTabs([record])),
      contextAction("Save to group…", () => addRecordsToGroup([record])),
      contextDivider(),
      contextAction("Copy URL", () => copyUrl(record.url)),
      contextAction("Close tab", () => closeOneLive(record), true)
    );
  } else {
    menu.append(
      contextAction("Open in current window", () => openSavedTab(record, "current")),
      contextAction("Open in new window", () => openSavedTab(record, "new-window")),
      contextAction("Add to group…", () => addRecordsToGroup([record])),
      contextAction(record.status === "done" ? "Mark as to do" : "Mark as done", () => setSavedStatus([record.id], record.status === "done" ? "todo" : "done")),
      contextDivider(),
      contextAction("Copy URL", () => copyUrl(record.url)),
      contextAction("Delete saved tab", () => deleteSavedTabs([record.id]), true)
    );
  }
  positionContextMenu(x, y);
}

/** Builds and shows the menu for a group card. */
function showGroupContextMenu(group, x, y) {
  hideMenus();
  const menu = elements["context-menu"];
  menu.replaceChildren(
    contextAction("View saved tabs", () => viewGroup(group.id)),
    contextAction("Restore in current window", () => restoreGroup(group, "current")),
    contextAction("Restore in new window", () => restoreGroup(group, "new-window")),
    contextDivider(),
    contextAction("Rename group…", () => renameGroup(group)),
    // Also available from the menu so it can be reached by keyboard or right-click.
    contextAction("Remove duplicates…", () => removeDuplicatesFromGroup(group)),
    contextAction("Delete group", () => deleteGroup(group), true)
  );
  positionContextMenu(x, y);
}

/**
 * Downloads the whole library as a JSON backup file named with today's date,
 * e.g. endless-tab-manager-2026-11-25.json.
 */
function exportEverything() {
  const payload = ETM.buildExport(model.state);
  // A Blob is file content held in memory; createObjectURL gives it a
  // temporary address that a download link can point to.
  const blob = new Blob([JSON.stringify(payload, null, EXPORT_JSON_INDENT_SPACES)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  // Create an invisible link, click it to start the download, then remove it.
  const anchor = document.createElement("a");
  const stamp = new Date().toISOString().slice(0, ISO_DATE_PART_LENGTH);
  anchor.href = url;
  anchor.download = `endless-tab-manager-${stamp}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Free the temporary address once the download has had time to start.
  setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME_MS);
  showToast("Backup exported.");
}

/**
 * Reads a chosen backup file, shows what it contains, and asks whether to
 * merge it with or replace the current library. An undo snapshot is taken
 * before anything changes.
 */
async function handleImportFile(file) {
  if (!file) return;
  try {
    model.pendingImport = ETM.parseImport(await file.text());
  } catch (error) {
    // Clear the file picker so the same file can be chosen again.
    elements["import-file"].value = "";
    throw error;
  }
  const imported = model.pendingImport.state;
  elements["import-summary"].textContent = `This backup contains ${imported.tabs.length} tab${imported.tabs.length === 1 ? "" : "s"} and ${imported.groups.length} group${imported.groups.length === 1 ? "" : "s"}.`;
  elements["import-dialog"].returnValue = "cancel";
  elements["import-dialog"].showModal();
  // Wait for the dialog; resolves to "merge", "replace", or null if cancelled.
  const mode = await new Promise((resolve) => {
    elements["import-dialog"].addEventListener("close", () => {
      if (elements["import-dialog"].returnValue !== "default") return resolve(null);
      resolve(new FormData(elements["import-form"]).get("import-mode"));
    }, { once: true });
  });
  elements["import-file"].value = "";
  if (!mode) return;
  const previous = await ETM.loadState();
  await ETM.addHistorySnapshot("Before importing a backup", previous);
  const next = mode === "replace"
    ? model.pendingImport.state
    : ETM.mergeImportedState(previous, model.pendingImport.state, previous.settings.duplicatePolicy);
  model.state = await ETM.saveState(next);
  model.history = await ETM.loadHistory();
  model.pendingImport = null;
  applyTheme();
  render();
  showToast("Backup imported successfully.");
}

/** Opens the settings dialog filled with the current settings. */
function openSettings() {
  const settings = model.state.settings;
  elements["theme-select"].value = settings.theme;
  elements["duplicate-select"].value = settings.duplicatePolicy;
  elements["close-pinned-input"].checked = settings.closePinned;
  elements["restore-background-input"].checked = settings.restoreInBackground;
  elements["settings-dialog"].returnValue = "cancel";
  elements["settings-dialog"].showModal();
}

/** Saves the values from the settings dialog. */
async function saveSettingsFromDialog() {
  await mutateState("Before changing settings", (state) => {
    state.settings.theme = elements["theme-select"].value;
    state.settings.duplicatePolicy = elements["duplicate-select"].value;
    state.settings.closePinned = elements["close-pinned-input"].checked;
    state.settings.restoreInBackground = elements["restore-background-input"].checked;
  }, { history: false });
  showToast("Settings saved.");
}

/** The theme button: switches between light and dark. */
async function toggleTheme() {
  const nextTheme = currentThemeIsDark() ? "light" : "dark";
  await mutateState("Switch theme", (state) => {
    state.settings.theme = nextTheme;
  }, { history: false });
}

/** Opens the history dialog listing undo snapshots, newest first. */
function openHistory() {
  elements["history-list"].replaceChildren();
  if (!model.history.length) {
    elements["history-list"].append(makeElement("div", "history-empty", "No backups yet. A backup is created before deletions, imports and organisational changes."));
  } else {
    model.history.forEach((snapshot, index) => {
      const row = makeElement("div", "history-row");
      const copy = makeElement("div");
      copy.append(makeElement("strong", "", snapshot.label), makeElement("small", "", formatDate(snapshot.createdAt)));
      // The newest entry is labelled "Undo", older ones "Restore".
      row.append(copy, makeButton(index === 0 ? "Undo" : "Restore", "mini-button", async () => {
        elements["history-dialog"].close("cancel");
        await restoreHistorySnapshot(snapshot.id);
      }));
      elements["history-list"].append(row);
    });
  }
  elements["history-dialog"].showModal();
}

/**
 * Puts the library back to an earlier snapshot. The current library is saved
 * as a new snapshot first, so restoring can itself be undone.
 */
async function restoreHistorySnapshot(id) {
  const history = await ETM.loadHistory();
  const snapshot = history.find((item) => item.id === id);
  if (!snapshot) return showToast("That backup is no longer available.", "error");
  const current = await ETM.loadState();
  // Remove the snapshot being restored and add the current state at the top.
  const remaining = history.filter((item) => item.id !== id);
  remaining.unshift({ id: ETM.makeId("history"), label: "Before restoring history", createdAt: ETM.nowIso(), state: current });
  await ETM.saveHistory(remaining);
  model.state = await ETM.saveState(snapshot.state);
  model.history = await ETM.loadHistory();
  model.selected.clear();
  model.expandedKey = null;
  applyTheme();
  render();
  showToast("Previous state restored.");
}

/** The Undo button: restores the newest snapshot. */
async function undoLatest() {
  if (!model.history.length) return;
  await restoreHistorySnapshot(model.history[0].id);
}

/** Changes the sort order: the viewed group's own order, or the general one. */
async function changeSort(mode) {
  const group = getActiveGroup();
  await mutateState("Change tab order", (state) => {
    if (model.view === "saved" && group) {
      const target = state.groups.find((item) => item.id === group.id);
      if (target) target.sortMode = mode;
    } else {
      state.settings.sortMode = mode;
    }
  }, { history: false });
}

/** Flips between ascending and descending order. */
async function reverseSort() {
  const current = currentSort();
  const nextDirection = current.direction === "asc" ? "desc" : "asc";
  const group = getActiveGroup();
  await mutateState("Reverse tab order", (state) => {
    if (model.view === "saved" && group) {
      const target = state.groups.find((item) => item.id === group.id);
      if (target) target.sortDirection = nextDirection;
    } else {
      state.settings.sortDirection = nextDirection;
    }
  }, { history: false });
}

/** Changes the to-do/done filter ("all", "todo" or "done"). */
async function changeStatusFilter(status) {
  await mutateState("Change status filter", (state) => {
    state.settings.statusFilter = status;
  }, { history: false });
}

// ===========================================================================
// 9. Wiring: connect buttons, keys and browser events to the actions above
// ===========================================================================

// The view tabs at the top (Live / Saved / Groups).
document.querySelectorAll(".view-tab").forEach((button) => {
  button.addEventListener("click", () => {
    prepareViewChange();
    model.view = button.dataset.view;
    if (model.view !== "saved") model.activeGroupId = null;
    model.selected.clear();
    model.expandedKey = null;
    render();
    scheduleUiStateSave();
  });
});

// Toolbar buttons.
elements["save-session-button"].addEventListener("click", () => saveSession(false).catch(showError));
elements["save-close-button"].addEventListener("click", () => saveSession(true).catch(showError));
elements["undo-button"].addEventListener("click", () => undoLatest().catch(showError));
elements["theme-button"].addEventListener("click", () => toggleTheme().catch(showError));

// The "more" (⋯) button opens or closes its menu.
elements["more-button"].addEventListener("click", (event) => {
  // Stop this click reaching the document listener below, which hides menus.
  event.stopPropagation();
  const next = elements["more-menu"].hidden;
  hideMenus();
  elements["more-menu"].hidden = !next;
  elements["more-button"].setAttribute("aria-expanded", String(next));
});

// Items in the "more" menu each carry a data-command naming what to do.
elements["more-menu"].addEventListener("click", (event) => {
  const button = event.target.closest("button[data-command]");
  if (!button) return;
  hideMenus();
  // A lookup table from command name to the function that carries it out.
  const commands = {
    import: () => elements["import-file"].click(),
    export: exportEverything,
    "auto-group": () => autoGroup(),
    history: openHistory,
    settings: openSettings,
    "open-expanded": openExpandedView,
    "return-to-panel": returnToSidePanel,
    close: closeCurrentView
  };
  // `?.()` calls the function only if the command exists.
  Promise.resolve(commands[button.dataset.command]?.()).catch(showError);
});

// Typing in the search box filters straight away and jumps back to the top.
elements["search-input"].addEventListener("input", () => {
  model.search = elements["search-input"].value;
  model.scrollPositions[model.view] = 0;
  elements.content.scrollTop = 0;
  render();
  scheduleUiStateSave();
});
// Sort, direction and status filter controls.
elements["sort-select"].addEventListener("change", () => changeSort(elements["sort-select"].value).catch(showError));
elements["sort-direction-button"].addEventListener("click", () => reverseSort().catch(showError));
elements["status-filter"].addEventListener("change", () => changeStatusFilter(elements["status-filter"].value).catch(showError));
// The "×" on the group chip stops filtering by group.
elements["clear-group-filter"].addEventListener("click", () => {
  model.activeGroupId = null;
  model.scrollPositions.saved = 0;
  model.selected.clear();
  model.pendingScrollRestore = true;
  render();
  scheduleUiStateSave();
});
// Selection bar: clear, and select/unselect all visible rows.
elements["clear-selection-button"].addEventListener("click", () => {
  model.selected.clear();
  render();
});
elements["select-all-button"].addEventListener("click", () => {
  // If everything visible is already ticked, untick all; otherwise tick all.
  const allSelected = model.visibleKeys.every((key) => model.selected.has(key));
  model.visibleKeys.forEach((key) => allSelected ? model.selected.delete(key) : model.selected.add(key));
  render();
});

// The button shown in an empty view (its text comes from emptyCopy()).
elements["empty-action"].addEventListener("click", () => {
  if (model.view === "saved" && getActiveGroup()) {
    // "Show all saved tabs"
    prepareViewChange();
    model.activeGroupId = null;
    model.scrollPositions.saved = 0;
  } else if (model.view === "groups" && model.state.tabs.length) {
    // "Auto-group saved tabs"
    autoGroup().catch(showError);
    return;
  } else {
    // "View current tabs"
    prepareViewChange();
    model.view = "live";
  }
  render();
  scheduleUiStateSave();
});

// Remember the scroll position. `passive: true` tells the browser we will not
// block scrolling, which keeps it smooth.
elements.content.addEventListener("scroll", () => scheduleUiStateSave(SCROLL_STATE_SAVE_DELAY_MS), { passive: true });

// When the page is closing, save UI state immediately (there is no time to wait).
window.addEventListener("pagehide", () => {
  captureScrollPosition();
  chrome.storage.local.set({ [UI_STATE_KEY]: uiStateSnapshot() });
});

// A backup file was chosen in the hidden file picker.
elements["import-file"].addEventListener("change", () => handleImportFile(elements["import-file"].files[0]).catch(showError));

// Save settings only when the dialog was closed with its Save button.
elements["settings-dialog"].addEventListener("close", () => {
  if (elements["settings-dialog"].returnValue === "default") saveSettingsFromDialog().catch(showError);
});

// Clicking anywhere outside a menu closes the menus.
document.addEventListener("click", (event) => {
  if (!event.target.closest(".menu") && !event.target.closest("#more-button")) hideMenus();
});

// Keyboard shortcuts: Escape closes menus; Ctrl/Cmd+F focuses search;
// Ctrl/Cmd+S saves the session (live view only). preventDefault() stops the
// browser's own Find / Save Page actions.
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") hideMenus();
  if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === "f") {
    event.preventDefault();
    elements["search-input"].focus();
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === "s" && model.view === "live") {
    event.preventDefault();
    saveSession(false).catch(showError);
  }
});

// Keep the live list up to date as tabs open, close, move, change or switch.
chrome.tabs.onCreated.addListener(() => {
  if (model.view === "live") scheduleLoad();
});
chrome.tabs.onRemoved.addListener(() => {
  if (model.view === "live") scheduleLoad();
});
chrome.tabs.onMoved.addListener(() => {
  if (model.view === "live") scheduleLoad();
});
chrome.tabs.onUpdated.addListener(() => {
  if (model.view === "live") scheduleLoad(RELOAD_AFTER_TAB_UPDATED_DELAY_MS);
});
chrome.tabs.onActivated.addListener(() => {
  if (model.view === "live") scheduleLoad(RELOAD_AFTER_TAB_ACTIVATED_DELAY_MS);
});
// Reload when saved data changes elsewhere (for example in another window's
// panel, or the expanded view).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[ETM.STATE_KEY] || changes[ETM.HISTORY_KEY] || (changes[ETM.TAB_META_KEY] && model.view === "live")) {
    scheduleLoad(RELOAD_AFTER_STORAGE_CHANGE_DELAY_MS);
  }
});

// Follow the operating system's dark-mode switch while the page is open.
const themeMedia = matchMedia("(prefers-color-scheme: dark)");
themeMedia.addEventListener?.("change", applyTheme);

// The message type background.js listens for to swap the toolbar icon. Keep it
// identical to COLOR_SCHEME_MESSAGE_TYPE in background.js and offscreen-theme.js.
const COLOR_SCHEME_MESSAGE_TYPE = "endless-tab-manager:color-scheme";

/**
 * Tells background.js whether the system is in dark mode, so the toolbar icon
 * matches. The hidden theme watcher normally does this on its own; this is a
 * back-up for Chromium browsers without that feature. Errors are ignored.
 */
function reportColorSchemeForToolbarIcon() {
  chrome.runtime
    .sendMessage({ type: COLOR_SCHEME_MESSAGE_TYPE, dark: themeMedia.matches })
    .catch(() => {});
}
themeMedia.addEventListener?.("change", reportColorSchemeForToolbarIcon);
reportColorSchemeForToolbarIcon();

// Start: load everything and draw the page for the first time.
loadModel().catch(showError);
