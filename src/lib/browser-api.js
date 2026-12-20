/**
 * Cross-browser extension API shim.
 *
 * Firefox exposes Promise-based APIs under `globalThis.browser`.
 * Chrome exposes APIs under `globalThis.chrome` (mostly Promise-based in MV3,
 * with callback support for older builds).
 *
 * All extension files use `globalThis.CFG_BROWSER` so the exact same code
 * runs on Firefox and Chrome without browser-specific checks everywhere.
 */
(function () {
  "use strict";

  const hasBrowser =
    typeof globalThis.browser !== "undefined" &&
    Boolean(globalThis.browser.runtime && globalThis.browser.storage);

  const raw = hasBrowser ? globalThis.browser : globalThis.chrome;

  function storageGet(keys) {
    if (hasBrowser) {
      return raw.storage.local.get(keys);
    }
    return new Promise((resolve, reject) => {
      raw.storage.local.get(keys, (result) => {
        const err = raw.runtime.lastError;
        if (err) reject(new Error(err.message));
        else resolve(result || {});
      });
    });
  }

  function storageSet(items) {
    if (hasBrowser) {
      return raw.storage.local.set(items);
    }
    return new Promise((resolve, reject) => {
      raw.storage.local.set(items, () => {
        const err = raw.runtime.lastError;
        if (err) reject(new Error(err.message));
        else resolve();
      });
    });
  }

  function storageRemove(keys) {
    if (hasBrowser) {
      return raw.storage.local.remove(keys);
    }
    return new Promise((resolve, reject) => {
      raw.storage.local.remove(keys, () => {
        const err = raw.runtime.lastError;
        if (err) reject(new Error(err.message));
        else resolve();
      });
    });
  }

  function sendMessage(message) {
    if (hasBrowser) {
      return raw.runtime.sendMessage(message);
    }
    return new Promise((resolve, reject) => {
      raw.runtime.sendMessage(message, (response) => {
        const err = raw.runtime.lastError;
        if (err) reject(new Error(err.message));
        else resolve(response);
      });
    });
  }

  function onMessageAddListener(listener) {
    raw.runtime.onMessage.addListener((message, sender, sendResponse) => {
      const result = listener(message, sender);
      // If listener returns a Promise, keep the message channel open until resolved.
      if (result && typeof result.then === "function") {
        result
          .then((data) => sendResponse(data))
          .catch((error) =>
            sendResponse({
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            })
          );
        return true;
      }
      if (typeof result !== "undefined") {
        sendResponse(result);
      }
      return false;
    });
  }

  function onStorageChanged(listener) {
    if (raw.storage && raw.storage.onChanged && typeof raw.storage.onChanged.addListener === "function") {
      raw.storage.onChanged.addListener((changes, areaName) => {
        if (areaName === "local") listener(changes);
      });
    }
  }

  function getRuntimeURL(resourcePath) {
    return raw.runtime.getURL(resourcePath);
  }

  function getManifestVersion() {
    return raw.runtime.getManifest ? raw.runtime.getManifest().version : "1.0.0";
  }

  globalThis.CFG_BROWSER = {
    isFirefox: hasBrowser,
    storage: {
      get: storageGet,
      set: storageSet,
      remove: storageRemove,
      onChanged: onStorageChanged,
    },
    runtime: {
      sendMessage,
      onMessage: onMessageAddListener,
      getURL: getRuntimeURL,
      getVersion: getManifestVersion,
    },
  };
})();
