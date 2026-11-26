/*
 * shared.js — the shared "library" used by every part of the extension.
 *
 * WHAT THIS FILE DOES
 * It holds all the logic that does not depend on a particular page:
 *   - the shape of the saved data ("state"): saved tabs, groups and settings;
 *   - "sanitize" functions that repair or reject damaged/unknown data;
 *   - sorting, searching and automatic grouping of saved tabs;
 *   - export/import of backups, and merging an import into existing data;
 *   - removing duplicate links from a group;
 *   - reading and writing Chrome's local storage, plus an undo history.
 *
 * WHO USES IT
 * background.js, sidepanel.js and deferred.html all load this file, and the
 * Node.js tests in tests/ load it too. That is why it is wrapped in the
 * "module pattern" below: it works in a browser page, a service worker and Node.
 *
 * NOTES FOR READERS NEW TO JAVASCRIPT
 * - `const` creates a name whose value is never reassigned; `let` one that can be.
 * - `{ ... }` creates an "object" (a set of named values, like a dictionary).
 * - `[ ... ]` creates an "array" (an ordered list).
 * - `(x) => x + 1` is an "arrow function": a short way to write a function.
 * - `...list` ("spread") expands a list or object into its individual items.
 * - `a ?? b` means "a, unless a is null/undefined, in which case b".
 */

// Outer wrapper: builds the API with `factory` and publishes it.
// `( function ... )(arguments)` defines the function and immediately runs it.
(function initialiseEndlessTabManager(root, factory) {
  const api = factory();
  // Browser pages and the service worker reach the API as `EndlessTabManager`.
  root.EndlessTabManager = api;
  // Node.js (the test runner) reaches it through `require("../shared.js")`.
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(globalThis, function createEndlessTabManagerApi() {
  // Strict mode: report common mistakes as errors instead of ignoring them.
  "use strict";

  // ---------------------------------------------------------------------------
  // Constants
  // ---------------------------------------------------------------------------

  // Version number of the saved-data format. Raise it if the format changes in
  // a way older copies of the extension could not understand.
  const SCHEMA_VERSION = 1;
  // Names ("keys") under which each kind of data is kept in Chrome storage.
  // Changing these later would make existing users lose their saved data.
  const STATE_KEY = "endlessTabManagerStateV1";
  const TAB_META_KEY = "endlessTabManagerTabMetaV1";
  const HISTORY_KEY = "endlessTabManagerHistoryV1";
  // Storage key for the side panel's remembered view, search and scroll
  // position. Kept here with the other keys so all names live in one place.
  const UI_STATE_KEY = "endlessTabManagerUiStateV1";
  // How many undo snapshots are kept; older ones are dropped.
  const MAX_HISTORY = 12;

  // Label written into every export file so imports can recognise our files.
  const EXPORT_FORMAT_NAME = "endless-tab-manager";

  // Settings for the fallback id generator in makeId() (used only on browsers
  // without crypto.randomUUID). Base 36 writes numbers using 0-9 and a-z.
  const BASE36_RADIX = 36;
  // Math.random().toString(36) looks like "0.k3j5h2...": skip the "0." prefix
  // and keep the next 8 characters.
  const RANDOM_ID_START = 2;
  const RANDOM_ID_END = 10;

  // A link must appear at least this many times in a group to be a duplicate.
  const MIN_COPIES_FOR_DUPLICATE = 2;

  // Returns the current date and time as ISO text, e.g. "2026-11-25T22:46:55.000Z".
  // ISO text sorts correctly as plain text, which the sorting code relies on.
  const nowIso = () => new Date().toISOString();

  /**
   * Creates a unique id such as "tab_1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed".
   *
   * @param {string} prefix - A word describing the kind of item ("tab", "group"...).
   * @returns {string} The new id.
   */
  function makeId(prefix) {
    // Prefer the browser's built-in random UUID generator when it exists.
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return `${prefix}_${uuid}`;
    // Fallback: current time plus some random characters, both in base 36.
    return `${prefix}_${Date.now().toString(BASE36_RADIX)}_${Math.random().toString(BASE36_RADIX).slice(RANDOM_ID_START, RANDOM_ID_END)}`;
  }

  /**
   * Makes a deep, independent copy of plain data, so changing the copy never
   * changes the original. (Works by turning it into JSON text and back.)
   */
  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /**
   * The settings a brand-new user starts with.
   * @returns {object} A fresh settings object.
   */
  function defaultSettings() {
    return {
      theme: "system",            // follow the operating system's light/dark mode
      sortMode: "initial",        // keep tabs in their original browser order
      sortDirection: "asc",       // ascending (A→Z, oldest→newest)
      statusFilter: "all",        // show both to-do and done tabs
      duplicatePolicy: "skip",    // when saving a link that is already saved, skip it
      closePinned: false,         // "save and close" leaves pinned tabs open
      restoreInBackground: false  // restored tabs open in the foreground
    };
  }

  /**
   * An empty library: no tabs, no groups, default settings.
   * @returns {object} A fresh state object.
   */
  function defaultState() {
    const timestamp = nowIso();
    return {
      schemaVersion: SCHEMA_VERSION,
      tabs: [],
      groups: [],
      settings: defaultSettings(),
      createdAt: timestamp,
      updatedAt: timestamp
    };
  }

  // ---------------------------------------------------------------------------
  // Small type-checking helpers
  // ---------------------------------------------------------------------------

  /** true if `value` is a plain object (not null, not an array). */
  function isRecord(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
  }

  /** Returns `value` if it is text, otherwise `fallback` ("" unless given). */
  function asString(value, fallback = "") {
    return typeof value === "string" ? value : fallback;
  }

  /** Returns `value` if it is text that parses as a date, otherwise `fallback`. */
  function asDateString(value, fallback = null) {
    if (typeof value !== "string") return fallback;
    // Date.parse gives NaN ("not a number") for text that is not a date.
    return Number.isNaN(Date.parse(value)) ? fallback : value;
  }

  // ---------------------------------------------------------------------------
  // URL helpers
  // ---------------------------------------------------------------------------

  /**
   * Tidies an address into the browser's standard spelling (for example
   * "HTTPS://Example.com" becomes "https://example.com/"), so that two
   * spellings of the same link compare as equal. Text that is not a valid
   * address is returned trimmed but otherwise unchanged.
   */
  function normalizeUrl(value) {
    const input = asString(value).trim();
    if (!input) return "";
    try {
      return new URL(input).href;
    } catch {
      return input;
    }
  }

  /**
   * Works out a short site name for display, e.g. "https://www.bbc.co.uk/news"
   * becomes "bbc.co.uk". Pages without a host (such as "chrome://settings")
   * return their scheme ("chrome"), and unreadable input returns "Unknown site".
   */
  function domainFromUrl(value) {
    const input = normalizeUrl(value);
    if (!input) return "Unknown site";
    try {
      const parsed = new URL(input);
      // Remove a leading "www." (any letter case) and lower-case the rest.
      if (parsed.hostname) return parsed.hostname.replace(/^www\./i, "").toLowerCase();
      return parsed.protocol.replace(":", "") || "Local page";
    } catch {
      return "Unknown site";
    }
  }

  // ---------------------------------------------------------------------------
  // "Sanitize" functions. Saved data and import files might be old, damaged or
  // hand-edited, so everything is passed through these before use. Each one
  // keeps known-good values and replaces anything else with a safe default.
  // ---------------------------------------------------------------------------

  /** Returns a complete, valid settings object built from `settings`. */
  function sanitizeSettings(settings) {
    const defaults = defaultSettings();
    if (!isRecord(settings)) return defaults;
    // The allowed values for each setting. A Set makes "is this allowed?" quick.
    const themes = new Set(["system", "light", "dark"]);
    const sorts = new Set(["initial", "title", "domain", "url", "opened", "saved"]);
    const directions = new Set(["asc", "desc"]);
    const statuses = new Set(["all", "todo", "done"]);
    const policies = new Set(["skip", "replace", "keep"]);
    // For each setting: keep the saved value if allowed, otherwise use the default.
    return {
      theme: themes.has(settings.theme) ? settings.theme : defaults.theme,
      sortMode: sorts.has(settings.sortMode) ? settings.sortMode : defaults.sortMode,
      sortDirection: directions.has(settings.sortDirection) ? settings.sortDirection : defaults.sortDirection,
      statusFilter: statuses.has(settings.statusFilter) ? settings.statusFilter : defaults.statusFilter,
      duplicatePolicy: policies.has(settings.duplicatePolicy) ? settings.duplicatePolicy : defaults.duplicatePolicy,
      closePinned: Boolean(settings.closePinned),
      restoreInBackground: Boolean(settings.restoreInBackground)
    };
  }

  /**
   * Returns a valid group object, or null if `group` cannot be used
   * (for example it has no name).
   */
  function sanitizeGroup(group) {
    if (!isRecord(group)) return null;
    const name = asString(group.name).trim();
    if (!name) return null;
    // "manual" = made by the user, "session" = from "save session",
    // "automatic" = created by automatic grouping.
    const types = new Set(["manual", "session", "automatic"]);
    return {
      id: asString(group.id) || makeId("group"),
      name,
      type: types.has(group.type) ? group.type : "manual",
      // Which automatic-grouping rule made this group (null for other groups).
      autoRule: ["domain", "alphabetical", "date"].includes(group.autoRule) ? group.autoRule : null,
      sortMode: ["initial", "title", "domain", "url", "opened", "saved"].includes(group.sortMode)
        ? group.sortMode
        : "initial",
      sortDirection: group.sortDirection === "desc" ? "desc" : "asc",
      createdAt: asDateString(group.createdAt, nowIso())
    };
  }

  /**
   * Returns a valid saved-tab object, or null if `tab` has no usable address.
   *
   * @param {object} tab - The raw tab record.
   * @param {Set|null} validGroupIds - If given, group links to ids not in this
   *   set are dropped (so a tab cannot point at a group that does not exist).
   */
  function sanitizeTab(tab, validGroupIds = null) {
    if (!isRecord(tab)) return null;
    const url = normalizeUrl(tab.url);
    if (!url) return null;
    // Keep only text ids of real groups, with repeats removed
    // (`[...new Set(list)]` is a common way to remove duplicates from a list).
    const groupIds = Array.isArray(tab.groupIds)
      ? [...new Set(tab.groupIds.filter((id) => typeof id === "string" && (!validGroupIds || validGroupIds.has(id))))]
      : [];
    return {
      id: asString(tab.id) || makeId("tab"),
      // Use the address as the title if the title is missing.
      title: asString(tab.title).trim() || url,
      url,
      domain: domainFromUrl(url),
      favIconUrl: asString(tab.favIconUrl),          // the site's small icon
      createdAt: asDateString(tab.createdAt, null),  // when the tab was opened
      createdAtReliable: Boolean(tab.createdAtReliable),
      savedAt: asDateString(tab.savedAt, nowIso()),  // when it was saved here
      originalIndex: Number.isFinite(tab.originalIndex) ? tab.originalIndex : 0,
      originalWindowId: Number.isFinite(tab.originalWindowId) ? tab.originalWindowId : null,
      pinned: Boolean(tab.pinned),
      // Only "done" or "todo" are allowed; anything else counts as to-do.
      status: tab.status === "done" ? "done" : "todo",
      notes: asString(tab.notes),
      // Tags: trimmed text, empty ones removed (`filter(Boolean)`), no repeats.
      tags: Array.isArray(tab.tags)
        ? [...new Set(tab.tags.map((tag) => asString(tag).trim()).filter(Boolean))]
        : [],
      groupIds,
      lastOpenedAt: asDateString(tab.lastOpenedAt, null)
    };
  }

  /**
   * Returns a complete, valid state (the whole library) built from `value`.
   * Unusable groups and tabs are dropped, and repeated ids are replaced with
   * fresh ones so every id is unique.
   */
  function sanitizeState(value) {
    if (!isRecord(value)) return defaultState();
    // Clean every group; `.filter(Boolean)` removes the nulls for rejected ones.
    const groups = Array.isArray(value.groups) ? value.groups.map(sanitizeGroup).filter(Boolean) : [];
    const uniqueGroups = [];
    const groupIds = new Set();
    for (const group of groups) {
      // If an id has been seen already, give this group a new one.
      if (groupIds.has(group.id)) group.id = makeId("group");
      groupIds.add(group.id);
      uniqueGroups.push(group);
    }
    // Clean every tab, dropping links to groups that do not exist.
    const tabs = Array.isArray(value.tabs)
      ? value.tabs.map((tab) => sanitizeTab(tab, groupIds)).filter(Boolean)
      : [];
    const tabIds = new Set();
    for (const tab of tabs) {
      if (tabIds.has(tab.id)) tab.id = makeId("tab");
      tabIds.add(tab.id);
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      tabs,
      groups: uniqueGroups,
      settings: sanitizeSettings(value.settings),
      createdAt: asDateString(value.createdAt, nowIso()),
      updatedAt: asDateString(value.updatedAt, nowIso())
    };
  }

  /**
   * Turns a live Chrome tab into a saved-tab record.
   *
   * @param {object} tab - The Chrome tab.
   * @param {object} metadata - What background.js recorded about this tab.
   */
  function tabRecordFromChrome(tab, metadata = {}) {
    const createdAt = asDateString(metadata.createdAt, null);
    return sanitizeTab({
      id: makeId("tab"),
      // A tab still loading may only have a `pendingUrl` so far.
      title: tab.title || tab.pendingUrl || tab.url || "Untitled tab",
      url: tab.url || tab.pendingUrl,
      favIconUrl: tab.favIconUrl || "",
      createdAt,
      createdAtReliable: Boolean(metadata.createdAtReliable),
      savedAt: nowIso(),
      originalIndex: tab.index,
      originalWindowId: tab.windowId,
      pinned: tab.pinned,
      status: "todo",
      notes: "",
      tags: [],
      groupIds: []
    });
  }

  // ---------------------------------------------------------------------------
  // Sorting and searching
  // ---------------------------------------------------------------------------

  /**
   * Compares two pieces of text the way a person would: ignoring letter case
   * and accents, and treating digits as numbers ("tab 2" before "tab 10").
   * Returns a negative number, zero or a positive number (a before / equal / after b).
   */
  function compareText(a, b) {
    return String(a || "").localeCompare(String(b || ""), undefined, {
      sensitivity: "base",
      numeric: true
    });
  }

  /**
   * Returns a sorted copy of a list of tabs (the original list is not changed).
   *
   * @param {Array} tabs - Saved or live tabs.
   * @param {string} mode - "title", "domain", "url", "opened", "saved", or
   *   "initial" (original browser order).
   * @param {string} direction - "asc" or "desc".
   */
  function sortTabs(tabs, mode = "initial", direction = "asc") {
    // Multiplying a comparison by -1 reverses the order.
    const factor = direction === "desc" ? -1 : 1;
    const items = [...tabs];
    items.sort((a, b) => {
      let result = 0;
      if (mode === "title") result = compareText(a.title, b.title);
      else if (mode === "domain") result = compareText(a.domain || domainFromUrl(a.url), b.domain || domainFromUrl(b.url));
      else if (mode === "url") result = compareText(a.url, b.url);
      // Dates are ISO text, so comparing them as text gives date order.
      else if (mode === "opened") result = compareText(a.createdAt, b.createdAt);
      else if (mode === "saved") result = compareText(a.savedAt, b.savedAt);
      // "initial": saved tabs use originalIndex, live tabs use index.
      else result = (Number(a.originalIndex ?? a.index ?? 0) - Number(b.originalIndex ?? b.index ?? 0));
      // Tie-break on title so the order is always predictable.
      if (result === 0) result = compareText(a.title, b.title);
      return result * factor;
    });
    return items;
  }

  /**
   * true if the tab's title, address, site, notes or tags contain the search
   * text (ignoring case). An empty search matches everything.
   */
  function matchesSearch(tab, query) {
    const needle = asString(query).trim().toLocaleLowerCase();
    if (!needle) return true;
    // Join every searchable field into one lower-case "haystack" string.
    const haystack = [tab.title, tab.url, tab.domain, tab.notes, ...(tab.tags || [])]
      .filter(Boolean)
      .join(" ")
      .toLocaleLowerCase();
    return haystack.includes(needle);
  }

  // ---------------------------------------------------------------------------
  // Groups
  // ---------------------------------------------------------------------------

  /**
   * Returns a group name that is not already used, adding " (2)", " (3)"...
   * when needed. Comparison ignores letter case.
   */
  function uniqueGroupName(groups, requestedName) {
    const base = asString(requestedName).trim() || "Untitled group";
    const names = new Set(groups.map((group) => group.name.toLocaleLowerCase()));
    if (!names.has(base.toLocaleLowerCase())) return base;
    // The first repeat is numbered 2, so "Work" then becomes "Work (2)".
    let suffix = 2;
    while (names.has(`${base} (${suffix})`.toLocaleLowerCase())) suffix += 1;
    return `${base} (${suffix})`;
  }

  /**
   * Creates a new, valid group object.
   *
   * @param {string} name - The group's name.
   * @param {object} options - Optional type, autoRule, sortMode, sortDirection.
   */
  function createGroup(name, options = {}) {
    return sanitizeGroup({
      id: makeId("group"),
      name,
      type: options.type || "manual",
      autoRule: options.autoRule || null,
      sortMode: options.sortMode || "initial",
      sortDirection: options.sortDirection || "asc",
      createdAt: nowIso()
    });
  }

  /**
   * Works out which automatic group a tab belongs in under a rule:
   *   "domain"       → the site name, e.g. "youtube.com"
   *   "alphabetical" → the first letter of the title (A–Z), or "#" otherwise
   *   "date"         → the month it was saved, e.g. "November 2026"
   */
  function automaticGroupName(tab, rule) {
    if (rule === "domain") return tab.domain || domainFromUrl(tab.url);
    if (rule === "alphabetical") {
      const first = (tab.title || "").trim().charAt(0).toLocaleUpperCase();
      // Only plain A–Z letters get their own group.
      return /^[A-Z]$/.test(first) ? first : "#";
    }
    const date = new Date(tab.savedAt || Date.now());
    if (Number.isNaN(date.getTime())) return "Unknown date";
    // Intl.DateTimeFormat writes the month in the user's own language.
    return new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(date);
  }

  /**
   * Adds tabs to automatic groups by a rule, creating groups as needed.
   * Returns a new state; the input is not changed.
   *
   * @param {object} stateValue - The current library.
   * @param {Array|null} tabIds - Which tabs to group (null/undefined = all).
   * @param {string} rule - "domain", "alphabetical" or "date".
   */
  function applyAutomaticGrouping(stateValue, tabIds, rule) {
    const state = sanitizeState(stateValue);
    if (!["domain", "alphabetical", "date"].includes(rule)) return state;
    const selectedIds = new Set(tabIds || state.tabs.map((tab) => tab.id));
    for (const tab of state.tabs) {
      // `continue` skips to the next tab in the loop.
      if (!selectedIds.has(tab.id)) continue;
      const name = automaticGroupName(tab, rule);
      // Reuse an existing automatic group with this rule and name, if any.
      let group = state.groups.find(
        (candidate) => candidate.type === "automatic" && candidate.autoRule === rule && candidate.name === name
      );
      if (!group) {
        group = createGroup(name, {
          type: "automatic",
          autoRule: rule,
          // Sensible default sort for each kind of automatic group.
          sortMode: rule === "alphabetical" ? "title" : rule === "domain" ? "url" : "saved"
        });
        state.groups.push(group);
      }
      if (!tab.groupIds.includes(group.id)) tab.groupIds.push(group.id);
    }
    state.updatedAt = nowIso();
    return state;
  }

  // ---------------------------------------------------------------------------
  // Export and import
  // ---------------------------------------------------------------------------

  /** Wraps the library in the export-file format (saved as JSON by the UI). */
  function buildExport(stateValue) {
    const state = sanitizeState(stateValue);
    return {
      format: EXPORT_FORMAT_NAME,
      version: SCHEMA_VERSION,
      exportedAt: nowIso(),
      state
    };
  }

  /**
   * Reads an export file (as JSON text or an already-parsed object), checks it
   * is ours and not from a newer version, and returns it with a clean state.
   * Throws an Error with a readable message if the file cannot be used.
   */
  function parseImport(value) {
    const payload = typeof value === "string" ? JSON.parse(value) : value;
    // The file must be an object carrying our format label and a library.
    if (!isRecord(payload) || payload.format !== EXPORT_FORMAT_NAME || !isRecord(payload.state)) {
      throw new Error("This is not an Endless Tab Manager export file.");
    }
    if (Number(payload.version) > SCHEMA_VERSION) {
      throw new Error("This export was created by a newer version of Endless Tab Manager.");
    }
    return {
      format: payload.format,
      version: Number(payload.version) || 1,
      exportedAt: asDateString(payload.exportedAt, null),
      state: sanitizeState(payload.state)
    };
  }

  /**
   * Combines an imported library with the existing one.
   *
   * Groups with the same name (any case) and type are merged; others are added.
   * For a link that is already saved, `duplicatePolicy` decides what happens:
   *   "skip"    → keep the existing record, but add the imported groups, tags,
   *               notes (if the existing has none) and "done" status;
   *   "replace" → overwrite the existing record with the imported one, keeping
   *               its id and combined groups;
   *   "keep"    → add the imported link as a separate, second copy.
   * Returns a new state; neither input is changed.
   */
  function mergeImportedState(baseValue, incomingValue, duplicatePolicy = "skip") {
    const base = sanitizeState(baseValue);
    const incoming = sanitizeState(incomingValue);
    const result = clone(base);
    // Maps each imported group's id to the id it has in the merged result.
    const groupMap = new Map();

    // Step 1: merge or add groups.
    for (const incomingGroup of incoming.groups) {
      let target = result.groups.find(
        (group) => group.name.toLocaleLowerCase() === incomingGroup.name.toLocaleLowerCase() && group.type === incomingGroup.type
      );
      if (!target) {
        // A new group: copy it with a fresh id so it cannot clash.
        target = { ...incomingGroup, id: makeId("group") };
        result.groups.push(target);
      }
      groupMap.set(incomingGroup.id, target.id);
    }

    // Step 2: merge or add tabs.
    for (const incomingTab of incoming.tabs) {
      // Translate the tab's group ids into the merged result's ids.
      const mappedGroupIds = incomingTab.groupIds.map((id) => groupMap.get(id)).filter(Boolean);
      const normalized = normalizeUrl(incomingTab.url);
      const existing = result.tabs.find((tab) => normalizeUrl(tab.url) === normalized);
      if (existing && duplicatePolicy !== "keep") {
        // Either way the existing record joins the imported groups.
        existing.groupIds = [...new Set([...existing.groupIds, ...mappedGroupIds])];
        if (duplicatePolicy === "replace") {
          const preservedId = existing.id;
          const preservedGroups = existing.groupIds;
          // Copy every imported field over the existing record, then put the
          // preserved id and groups back.
          Object.assign(existing, clone(incomingTab), { id: preservedId, groupIds: preservedGroups });
        } else {
          // "skip": keep the existing record but fold in useful extras.
          if (!existing.notes && incomingTab.notes) existing.notes = incomingTab.notes;
          existing.tags = [...new Set([...existing.tags, ...incomingTab.tags])];
          if (incomingTab.status === "done") existing.status = "done";
        }
        continue;
      }
      // Not a duplicate (or policy "keep"): add as a new record with a fresh id.
      result.tabs.push({ ...clone(incomingTab), id: makeId("tab"), groupIds: mappedGroupIds });
    }
    result.updatedAt = nowIso();
    return sanitizeState(result);
  }

  // ---------------------------------------------------------------------------
  // Duplicate removal inside one saved group
  // ---------------------------------------------------------------------------
  // A "duplicate" is any saved tab in the same group whose URL matches another
  // tab's URL after normalizeUrl() has tidied it (the same rule the import
  // merge uses). For each set of matching tabs we keep one "keeper" record,
  // fold everything useful from the extra copies into it, and then delete the
  // extra copies from the library entirely.

  // Decides which copy of a duplicated link survives. Returns a negative
  // number when tab "a" should be kept ahead of tab "b". The copy that was
  // saved first wins; if two copies were saved at the same moment, the one
  // that sat further left in the original browser window wins.
  function compareKeeperPriority(a, b) {
    const savedOrder = compareText(a.savedAt, b.savedAt);
    if (savedOrder !== 0) return savedOrder;
    return Number(a.originalIndex || 0) - Number(b.originalIndex || 0);
  }

  // Finds every set of duplicated links inside one group.
  // Returns an array of clusters shaped like { keeper, extras }, where
  // "keeper" is the tab record that will stay and "extras" lists the other
  // copies of the same URL. Links that appear only once are not returned.
  function findGroupDuplicates(stateValue, groupId) {
    const state = sanitizeState(stateValue);

    // Only the tabs that belong to the requested group are considered.
    const tabsInGroup = state.tabs.filter((tab) => tab.groupIds.includes(groupId));

    // Bucket the group's tabs by their normalised URL.
    // A Map is a dictionary whose keys can be any value; here: URL → list of tabs.
    const tabsByUrl = new Map();
    for (const tab of tabsInGroup) {
      const comparableUrl = normalizeUrl(tab.url);
      if (!tabsByUrl.has(comparableUrl)) tabsByUrl.set(comparableUrl, []);
      tabsByUrl.get(comparableUrl).push(tab);
    }

    // Any bucket holding more than one tab is a duplicate cluster.
    const clusters = [];
    for (const matchingTabs of tabsByUrl.values()) {
      if (matchingTabs.length < MIN_COPIES_FOR_DUPLICATE) continue;
      // Sort by priority; the first becomes the keeper, the rest are extras.
      const [keeper, ...extras] = [...matchingTabs].sort(compareKeeperPriority);
      clusters.push({ keeper, extras });
    }
    return clusters;
  }

  // Counts how many extra copies would be deleted from a group.
  // Used by the interface to decide whether to show the button at all and
  // what number to put on it.
  function countGroupDuplicates(stateValue, groupId) {
    // `reduce` walks the list keeping a running total, starting from 0.
    return findGroupDuplicates(stateValue, groupId)
      .reduce((total, cluster) => total + cluster.extras.length, 0);
  }

  // Copies the useful details from the extra copies onto the keeper so that
  // nothing the person wrote is lost when the extras are deleted:
  //   - notes: every distinct note is kept, separated by a blank line
  //   - tags: the union of all tags
  //   - status: "done" if any copy had been marked done
  //   - groups: the union of every group any copy belonged to
  //   - lastOpenedAt: the most recent time any copy was opened
  function mergeDuplicateDetails(keeper, extras) {
    const allCopies = [keeper, ...extras];

    // Notes: trim each, drop empty ones, and drop exact repeats.
    const distinctNotes = [...new Set(allCopies.map((tab) => asString(tab.notes).trim()).filter(Boolean))];
    keeper.notes = distinctNotes.join("\n\n");

    // Tags and group memberships: combine without repeats.
    keeper.tags = [...new Set(allCopies.flatMap((tab) => tab.tags))];
    keeper.groupIds = [...new Set(allCopies.flatMap((tab) => tab.groupIds))];

    // Status: once any copy was ticked off, the merged link counts as done.
    const anyCopyDone = allCopies.some((tab) => tab.status === "done");
    keeper.status = anyCopyDone ? "done" : "todo";

    // Last opened: ISO date strings sort correctly as plain text, so the
    // largest string is the latest time.
    const openedTimes = allCopies.map((tab) => tab.lastOpenedAt).filter(Boolean).sort();
    keeper.lastOpenedAt = openedTimes.length ? openedTimes[openedTimes.length - 1] : null;
  }

  // Removes duplicate links from one group.
  // Returns { state, removedCount }: "state" is a new, sanitised library with
  // the extras deleted and their details merged into each keeper, and
  // "removedCount" is how many tab records were deleted. The input value is
  // never modified.
  function removeGroupDuplicates(stateValue, groupId) {
    // Work on a private copy so the caller's state is left untouched.
    const state = sanitizeState(clone(stateValue));
    const clusters = findGroupDuplicates(state, groupId);

    // Look up records by id so we edit the copy held in "state" itself.
    const tabsById = new Map(state.tabs.map((tab) => [tab.id, tab]));
    const idsToDelete = new Set();

    for (const cluster of clusters) {
      const keeper = tabsById.get(cluster.keeper.id);
      const extras = cluster.extras.map((extra) => tabsById.get(extra.id));
      mergeDuplicateDetails(keeper, extras);
      extras.forEach((extra) => idsToDelete.add(extra.id));
    }

    // Delete the extra copies from the whole library, not just the group.
    state.tabs = state.tabs.filter((tab) => !idsToDelete.has(tab.id));
    if (idsToDelete.size > 0) state.updatedAt = nowIso();
    return { state: sanitizeState(state), removedCount: idsToDelete.size };
  }

  // ---------------------------------------------------------------------------
  // Chrome storage
  // Chrome's storage functions report back through a "callback" function.
  // These two helpers wrap them in Promises so callers can simply `await` them.
  // Outside the extension (for example in the tests) they do nothing.
  // ---------------------------------------------------------------------------

  /**
   * Reads one or more keys from local storage. Resolves to an object of values.
   *
   * @param {string|string[]} keys - One key name, or a list of key names.
   */
  function storageGet(keys) {
    return new Promise((resolve, reject) => {
      if (!globalThis.chrome?.storage?.local) return resolve({});
      chrome.storage.local.get(keys, (result) => {
        // Chrome reports callback errors through `runtime.lastError`.
        const error = chrome.runtime?.lastError;
        if (error) reject(new Error(error.message));
        else resolve(result || {});
      });
    });
  }

  /** Writes an object of key/value pairs to local storage. */
  function storageSet(values) {
    return new Promise((resolve, reject) => {
      if (!globalThis.chrome?.storage?.local) return resolve();
      chrome.storage.local.set(values, () => {
        const error = chrome.runtime?.lastError;
        if (error) reject(new Error(error.message));
        else resolve();
      });
    });
  }

  /** Loads the whole library from storage (an empty library if none exists). */
  async function loadState() {
    const result = await storageGet(STATE_KEY);
    return sanitizeState(result[STATE_KEY]);
  }

  /** Cleans, time-stamps and saves the whole library. Returns what was saved. */
  async function saveState(stateValue) {
    const state = sanitizeState(stateValue);
    state.updatedAt = nowIso();
    // `[STATE_KEY]: state` uses the constant's value as the property name.
    await storageSet({ [STATE_KEY]: state });
    return state;
  }

  /** Loads the live-tab metadata kept by background.js. */
  async function loadTabMetadata() {
    const result = await storageGet(TAB_META_KEY);
    return isRecord(result[TAB_META_KEY]) ? result[TAB_META_KEY] : {};
  }

  /** Saves the live-tab metadata (anything not an object is saved as {}). */
  async function saveTabMetadata(metadata) {
    await storageSet({ [TAB_META_KEY]: isRecord(metadata) ? metadata : {} });
  }

  // ---------------------------------------------------------------------------
  // Undo history: a list of earlier copies of the library, newest first.
  // ---------------------------------------------------------------------------

  /** Loads the undo history list. */
  async function loadHistory() {
    const result = await storageGet(HISTORY_KEY);
    return Array.isArray(result[HISTORY_KEY]) ? result[HISTORY_KEY] : [];
  }

  /** Saves the undo history, keeping only the newest MAX_HISTORY entries. */
  async function saveHistory(history) {
    const safe = Array.isArray(history) ? history.slice(0, MAX_HISTORY) : [];
    await storageSet({ [HISTORY_KEY]: safe });
    return safe;
  }

  /**
   * Stores a copy of the library before a change, so it can be undone.
   *
   * @param {string} label - A description shown in the history list.
   * @param {object} stateValue - The library as it was before the change.
   */
  async function addHistorySnapshot(label, stateValue) {
    const history = await loadHistory();
    // `unshift` adds to the start of the list, so newest comes first.
    history.unshift({
      id: makeId("history"),
      label: asString(label, "Previous state"),
      createdAt: nowIso(),
      state: sanitizeState(stateValue)
    });
    return saveHistory(history);
  }

  // The public API: everything other files are allowed to use.
  // (`{ name }` is shorthand for `{ name: name }`.)
  return {
    SCHEMA_VERSION,
    STATE_KEY,
    TAB_META_KEY,
    HISTORY_KEY,
    UI_STATE_KEY,
    EXPORT_FORMAT_NAME,
    MAX_HISTORY,
    nowIso,
    makeId,
    clone,
    defaultSettings,
    defaultState,
    sanitizeSettings,
    sanitizeState,
    normalizeUrl,
    domainFromUrl,
    tabRecordFromChrome,
    sortTabs,
    matchesSearch,
    uniqueGroupName,
    createGroup,
    automaticGroupName,
    applyAutomaticGrouping,
    buildExport,
    parseImport,
    mergeImportedState,
    // Duplicate removal inside one saved group.
    findGroupDuplicates,
    countGroupDuplicates,
    removeGroupDuplicates,
    storageGet,
    storageSet,
    loadState,
    saveState,
    loadTabMetadata,
    saveTabMetadata,
    loadHistory,
    saveHistory,
    addHistorySnapshot
  };
});
