// Runs background.js + content.js against the real WASM with a minimal fake
// Chrome and timeline. Usage: node scripts/test-extension.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../extension/${p}`, import.meta.url));
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const tick = () => new Promise((r) => setTimeout(r, 30));

const changed = [];
const area = (name) => {
  const data = {};
  return {
    data,
    get: async (keys) => clone(Object.fromEntries([keys].flat().map((k) => [k, data[k]]))),
    set: async (obj) => {
      for (const [k, v] of Object.entries(obj)) {
        const change = { oldValue: clone(data[k]), newValue: clone(v) };
        data[k] = clone(v);
        changed.forEach((fn) => fn({ [k]: change }, name));
      }
    },
  };
};

let background;
const tabs = new Map(); // documentId -> the tab's onMessage listener
const local = area("local");
globalThis.fetch = async () => ({ arrayBuffer: async () => read("bloodblock.wasm") });
globalThis.chrome = {
  runtime: {
    getURL: (p) => p,
    onInstalled: { addListener() {} },
    onMessage: { addListener: (fn) => (background = fn) },
  },
  storage: { local, session: area("session"), onChanged: { addListener: (fn) => changed.push(fn) } },
  tabs: {
    sendMessage: async (_tab, msg, { documentId }) => {
      if (!tabs.has(documentId)) throw new Error("no document");
      let out;
      tabs.get(documentId)(msg, {}, (r) => (out = r));
      return out;
    },
  },
};

await import("../extension/background.js");
const ask = (msg, documentId = "popup") =>
  new Promise((res) => background(clone(msg), { tab: { id: 1 }, documentId }, res));
const cmd = (kind, flag) => ask({ type: "cmd", payload: { kind, flag, text: "", num: 0 } });
const store = () => local.data.bloodblock_store;
const evalTweet = (doc, handle, id) =>
  ask({ type: "eval_tweet", candidate: { handle, text: "blood", tweet_id: id } }, doc);

// A queued block is re-queued once its tab is gone.
tabs.set("a", (_m, _s, reply) => reply({ has: true }));
assert.equal((await evalTweet("a", "victim", "1")).decision.action, "block");
assert.equal((await evalTweet("b", "victim", "2")).decision.reason, "already_queued");
assert.equal(store().queue_len, 1);
tabs.delete("a");
await ask({ type: "get_state" });
assert.equal(store().queue_len, 0);
assert.equal((await evalTweet("b", "victim", "3")).decision.action, "block");

// Pause and dry run stop queued blocks.
for (const [kind, on, off] of [["set_enabled", false, true], ["set_dry_run", true, false]]) {
  await cmd(kind, on);
  assert.equal((await ask({ type: "may_block", handle: "victim" })).allowed, false);
  await cmd(kind, off);
}

// Repeated failures give up.
for (let i = 0; i < 3; i++) {
  assert.equal((await evalTweet("b", "broken", `f${i}`)).decision.action, "block");
  await ask({ type: "record_outcome", outcome: { handle: "broken", status: "failed" } });
}
assert.equal((await evalTweet("b", "broken", "f3")).decision.reason, "gave_up");

// Content script: a rebuilt node collapses again; leaving dry run rechecks it.
await cmd("set_dry_run", true);
const bars = [];
const el = () => ({ style: {}, dataset: {}, setAttribute() {}, append() {}, addEventListener() {}, remove() {} });
const makeArticle = () => {
  const link = { getAttribute: () => "/author/status/9" };
  const userName = { querySelector: () => link };
  const text = { innerText: "blood", parentElement: null };
  return {
    ...el(),
    isConnected: true,
    children: [],
    querySelector: (s) => (s.includes("User-Name") ? userName : null),
    querySelectorAll: () => [text],
    appendChild: (bar) => bars.push(bar),
  };
};
let timeline = [makeArticle()];
let mutate;
const posted = [];
globalThis.window = {};
globalThis.document = {
  cookie: "ct0=x",
  body: {},
  querySelector: () => null,
  querySelectorAll: (s) => (s.startsWith("article") ? timeline : []),
  createElement: el,
};
globalThis.location = { origin: "https://x.com" };
globalThis.MutationObserver = class {
  constructor(fn) { mutate = fn; }
  observe() {}
};
globalThis.requestAnimationFrame = (fn) => fn();
Object.defineProperty(globalThis, "navigator", { value: { locks: { request: (_n, fn) => fn() } } });
const xApi = async (url) => (posted.push(url), { ok: true });
chrome.runtime.sendMessage = (msg, cb) => ask(msg, "c").then(cb);
chrome.runtime.onMessage = { addListener: (fn) => tabs.set("c", fn) };

globalThis.fetch = xApi;
new Function(read("content.js").toString())();
await tick();
assert.equal(bars.length, 1);
timeline = [makeArticle()];
mutate();
await tick();
assert.equal(bars.length, 2, "rebuilt node collapses again");
assert.equal(posted.length, 0);

await cmd("set_dry_run", false);
await tick();
assert.equal(posted.length, 1, "leaving dry run blocks already-seen tweets");

console.log("ok: extension checks passed");
process.exit(0);
