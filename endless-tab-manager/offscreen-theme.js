/*
 * offscreen-theme.js — runs inside the hidden offscreen-theme.html page.
 *
 * WHAT THIS FILE DOES
 * Watches whether the browser/system is using a light or dark colour scheme
 * and reports it to the background service worker (background.js), which then
 * swaps the toolbar icon:
 *   - dark system theme  -> light (inverted) icon, so it stands out;
 *   - light system theme -> the original dark icon.
 *
 * It reports once as soon as it loads, and again every time the scheme changes
 * (for example when the operating system switches to dark mode at sunset).
 *
 * NOTES FOR READERS NEW TO JAVASCRIPT
 * - `matchMedia(query)` asks the browser whether a CSS media query is true
 *   right now and returns an object whose `.matches` is true or false. It also
 *   fires a "change" event whenever that answer changes.
 * - Offscreen documents may only use the `chrome.runtime` part of the
 *   extension API, so this page cannot change the icon itself; it sends a
 *   message and background.js does the work.
 */

// Strict mode turns common silent mistakes into visible errors.
"use strict";

// The CSS media query that is true when the user prefers a dark colour scheme.
const DARK_SCHEME_QUERY = "(prefers-color-scheme: dark)";

// The message type background.js listens for. Keep it identical to
// COLOR_SCHEME_MESSAGE_TYPE in background.js.
const COLOR_SCHEME_MESSAGE_TYPE = "endless-tab-manager:color-scheme";

// A live "media query list" whose `.matches` always reflects the current scheme.
const darkSchemeMedia = matchMedia(DARK_SCHEME_QUERY);

/**
 * Sends the current light/dark state to the background service worker.
 * Errors are ignored on purpose: if the service worker is restarting, the
 * next change (or the next start-up) will report again.
 */
function reportColorScheme() {
  chrome.runtime
    .sendMessage({ type: COLOR_SCHEME_MESSAGE_TYPE, dark: darkSchemeMedia.matches })
    .catch(() => {});
}

// Report again every time the user's light/dark preference changes.
darkSchemeMedia.addEventListener("change", reportColorScheme);

// Report the current state straight away, as soon as this page has loaded.
reportColorScheme();
