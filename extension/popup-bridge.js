// Bridges `blood-web`'s `localStorage` host hooks (`Cmds.storage_get` /
// `Cmds.storage_set`) to the MV3 background service worker and boots the
// `bloodblock` WASM island. Also works standalone in a regular browser tab
// using plain `localStorage` for local UI preview.

const STATE_KEY = "bloodblock:state";
const CMD_KEY = "bloodblock:cmd";
const STORAGE_KEY = "bloodblock_store";

const hasChrome = typeof chrome !== "undefined" && !!chrome.runtime?.sendMessage;
const origSetItem = Storage.prototype.setItem;

function writeLocal(key, val) {
  origSetItem.call(window.localStorage, key, val);
}

if (hasChrome) {
  Storage.prototype.setItem = function (key, value) {
    origSetItem.call(this, key, value);
    if (this === window.localStorage && key === CMD_KEY) {
      chrome.runtime.sendMessage({ type: "cmd", payload: String(value) }, (resp) => {
        if (!chrome.runtime.lastError && resp?.ok && resp.store) {
          writeLocal(STATE_KEY, JSON.stringify(resp.store));
        }
      });
    }
  };

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes[STORAGE_KEY]?.newValue) {
      writeLocal(STATE_KEY, JSON.stringify(changes[STORAGE_KEY].newValue));
    }
  });

  await new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "get_state" }, (resp) => {
      if (!chrome.runtime.lastError && resp?.ok && resp.store) {
        writeLocal(STATE_KEY, JSON.stringify(resp.store));
      }
      resolve();
    });
  });
}

await import("./blood-boot-prod.min.js");
