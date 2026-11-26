/*
 * deferred.js — script for deferred.html, the lightweight "placeholder" page.
 *
 * WHAT THIS FILE DOES
 * When many saved tabs are restored at once, loading every real web page
 * immediately would be slow and memory hungry. Instead the extension opens this
 * tiny local page in each tab, with the real address passed in the page URL.
 * The placeholder waits quietly; as soon as the user actually selects that tab,
 * it swaps itself for the real web page.
 *
 * It has two modes, chosen by the `mode` value in the page URL:
 *   - "tab"     (default): a placeholder for one saved web page.
 *   - "landing": an information page saying how many placeholders are waiting.
 *
 * HOW THE FILE IS STRUCTURED
 * The whole file is one "module pattern": an outer function receives a
 * "factory" function, calls it to build the API object, and then shares that
 * object. This lets the same file work both in the browser and in the Node.js
 * test runner (tests/deferred.test.js).
 */

// The outer wrapper. `root` is the global object; `factory` builds the API.
// The surrounding `( ... )( ... )` means "define this function and call it now".
(function initialiseDeferredTabModule(root, factory) {
  // Build the API object (parseRequest, safeTargetUrl, initialise).
  const api = factory();
  // Make it reachable globally as `EndlessTabDeferred`.
  root.EndlessTabDeferred = api;
  // When loaded by Node.js (the tests), also export it the Node way.
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  // Only start the page logic in a real browser page that has the tabs API;
  // in the test runner there is no document, so nothing runs automatically.
  if (root.document && root.chrome?.tabs) api.initialise().catch(() => {});
})(globalThis, function createDeferredTabApi() {
  // Strict mode: report common mistakes as errors (applies inside this function).
  "use strict";

  // Longest title (in characters) accepted from the page URL. Keeps a very
  // long or malicious title from swamping the page.
  const MAX_TITLE_LENGTH = 500;

  // Title shown when the page URL does not supply one.
  const DEFAULT_TITLE = "Saved Tab Ready";

  // Number base used when converting the "count" text to a number (decimal).
  const DECIMAL_RADIX = 10;

  /**
   * Reads the settings that were passed in the page URL's query string
   * (the part after "?", for example "?target=https://...&title=News").
   *
   * @param {string} search - The query string, usually `location.search`.
   * @returns {{mode: string, target: string, title: string, count: number}}
   */
  function parseRequest(search) {
    // URLSearchParams splits a query string into named values.
    const params = new URLSearchParams(String(search || ""));
    // Convert the "count" text into a whole number. Missing → "0".
    const count = Number.parseInt(params.get("count") || "0", DECIMAL_RADIX);
    return {
      // Anything other than exactly "landing" is treated as a single-tab page.
      mode: params.get("mode") === "landing" ? "landing" : "tab",
      // The real web address to open later ("" if none was given).
      target: params.get("target") || "",
      // The title to show; trimmed and capped in length for safety.
      title: (params.get("title") || DEFAULT_TITLE).trim().slice(0, MAX_TITLE_LENGTH),
      // Only positive, real numbers are accepted; anything else becomes 0.
      count: Number.isFinite(count) && count > 0 ? count : 0
    };
  }

  /**
   * Checks that an address is safe to open, and returns it in normalised form.
   * "javascript:" and "data:" addresses are refused because they can run code
   * or hide content rather than open an ordinary web page.
   *
   * @param {*} value - The address to check.
   * @returns {string|null} The cleaned-up address, or null if it is unsafe/invalid.
   */
  function safeTargetUrl(value) {
    const target = String(value || "").trim();
    // A regular expression test: does the text start with javascript: or data:
    // (the `i` flag ignores upper/lower case)?
    if (!target || /^(?:javascript|data):/i.test(target)) return null;
    try {
      // `new URL()` throws an error for text that is not a valid address.
      return new URL(target).href;
    } catch {
      return null;
    }
  }

  /**
   * Colours the page light or dark to match the user's theme setting.
   * "system" follows the operating system's dark-mode preference.
   */
  async function applyTheme() {
    try {
      // Read saved settings through the shared library, if it is loaded.
      const state = await globalThis.EndlessTabManager?.loadState();
      const preference = state?.settings?.theme || "system";
      // Dark if the user chose dark, or chose "system" and the OS is in dark mode.
      const dark = preference === "dark"
        || (preference === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
      // Setting `data-theme` on the <html> element lets the CSS pick colours.
      document.documentElement.dataset.theme = dark ? "dark" : "light";
    } catch {
      // If settings cannot be read, fall back to the dark theme.
      document.documentElement.dataset.theme = "dark";
    }
  }

  /**
   * Main entry point: fills in the page and decides when to load the real site.
   */
  async function initialise() {
    const request = parseRequest(location.search);
    // Grab the three page elements this script controls (defined in deferred.html).
    const title = document.getElementById("deferred-title");
    const message = document.getElementById("deferred-message");
    const action = document.getElementById("deferred-action");
    await applyTheme();

    // Show the saved tab's title both in the browser tab and on the page.
    document.title = request.title;
    title.textContent = request.title;

    // --- Landing mode: an information page, not a placeholder for one site ---
    if (request.mode === "landing") {
      // Builds e.g. "1 saved tab is waiting" or "5 saved tabs are waiting".
      message.textContent = `${request.count} saved tab${request.count === 1 ? " is" : "s are"} waiting without loading. Select any saved tab to open its page.`;
      action.textContent = "Close this helper tab";
      action.hidden = false;
      // Clicking the button closes this helper tab.
      action.addEventListener("click", async () => {
        const tab = await chrome.tabs.getCurrent();
        if (Number.isFinite(tab?.id)) await chrome.tabs.remove(tab.id);
      });
      return;
    }

    // --- Tab mode: a placeholder for one saved web page ---
    const target = safeTargetUrl(request.target);
    if (!target) {
      message.textContent = "This saved address cannot be opened safely.";
      return;
    }

    // Guards against starting the navigation twice (several events can fire
    // together, for example "focus" and "visibilitychange").
    let navigating = false;

    /**
     * Replaces this placeholder with the real page, but only while this tab is
     * the one the user is looking at.
     */
    async function openWhenActive() {
      if (navigating) return;
      const tab = await chrome.tabs.getCurrent();
      // Do nothing if we cannot identify the tab or the user is elsewhere.
      if (!Number.isFinite(tab?.id) || !tab.active) return;
      navigating = true;
      try {
        // Point this tab at the real address.
        await chrome.tabs.update(tab.id, { url: target });
      } catch {
        // Navigation failed: allow another try and show a manual button.
        navigating = false;
        message.textContent = "The saved page could not be opened automatically.";
        action.hidden = false;
      }
    }

    // Three ways the page notices the user has switched to it:
    // a click on the button, the page becoming visible, or the window gaining focus.
    action.addEventListener("click", openWhenActive);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) openWhenActive().catch(() => {});
    });
    window.addEventListener("focus", () => openWhenActive().catch(() => {}));

    // If the user is already looking at this tab, open the real page straight away.
    const tab = await chrome.tabs.getCurrent();
    if (tab?.active) {
      await openWhenActive();
      return;
    }

    // Otherwise wait in the background. "Discarding" asks Chrome to unload the
    // tab from memory; it reloads this small page when the user selects it.
    message.textContent = "This saved page is waiting without using site resources. Select this tab whenever you want to load it.";
    if (Number.isFinite(tab?.id)) {
      try {
        await chrome.tabs.discard(tab.id);
      } catch {
        // If this Chromium variant refuses the discard, the tiny local page remains idle.
      }
    }
  }

  // The public API handed back to the outer wrapper (and to the tests).
  return { parseRequest, safeTargetUrl, initialise };
});
