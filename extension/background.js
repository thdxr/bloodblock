// MV3 background service worker — thin host around the zero-import Blood WASM
// engine (`bloodblock.wasm`, export `bb_call`). All matching, deduplication,
// allowlisting, and state transitions live in `src/core.blood`.

const STORAGE_KEY = "bloodblock_store";
const OP = {
  DEFAULT_STORE: 1,
  EVAL_TWEET: 2,
  RECORD_OUTCOME: 3,
  APPLY_CMD: 4,
  MATCH_TEST: 5,
};

const te = new TextEncoder();
const td = new TextDecoder("utf-8");

let enginePromise = null;
let chain = Promise.resolve();

async function loadEngine() {
  const url = chrome.runtime.getURL("bloodblock.wasm");
  const resp = await fetch(url);
  const bytes = await resp.arrayBuffer();
  const mod = await WebAssembly.compile(bytes);
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length !== 0) {
    throw new Error(`bloodblock: expected 0 WASM imports, got ${imports.length}`);
  }
  const inst = await WebAssembly.instantiate(mod, {});
  const ex = inst.exports;
  if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();

  let inCap = 4096;
  let outCap = 16384;
  let inPtr = ex.blood_alloc(inCap, 16) >>> 0;
  let outPtr = ex.blood_alloc(outCap, 16) >>> 0;

  function ensureIn(n) {
    if (n <= inCap) return;
    ex.blood_free(inPtr, inCap);
    inCap = Math.max(n, inCap * 2);
    inPtr = ex.blood_alloc(inCap, 16) >>> 0;
  }

  function ensureOut(n) {
    if (n <= outCap) return;
    ex.blood_free(outPtr, outCap);
    outCap = Math.max(n, outCap * 2);
    outPtr = ex.blood_alloc(outCap, 16) >>> 0;
  }

  return function call(op, payload) {
    const input = payload === undefined ? new Uint8Array(0) : te.encode(JSON.stringify(payload));
    ensureIn(input.byteLength);
    if (input.byteLength > 0) {
      new Uint8Array(ex.memory.buffer, inPtr, input.byteLength).set(input);
    }
    let need = Number(ex.bb_call(op, inPtr, input.byteLength, outPtr, outCap));
    if (need > outCap) {
      ensureOut(need);
      need = Number(ex.bb_call(op, inPtr, input.byteLength, outPtr, outCap));
    }
    if (need === 0) return null;
    const raw = td.decode(new Uint8Array(ex.memory.buffer, outPtr, need));
    return JSON.parse(raw);
  };
}

function getEngine() {
  if (!enginePromise) {
    enginePromise = loadEngine().catch((err) => {
      enginePromise = null;
      throw err;
    });
  }
  return enginePromise;
}

async function readStore(call) {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  const raw = data[STORAGE_KEY];
  if (raw && typeof raw === "object" && raw.settings) return raw;
  const fresh = call(OP.DEFAULT_STORE);
  await chrome.storage.local.set({ [STORAGE_KEY]: fresh });
  return fresh;
}

// Blocks waiting in some tab's queue, and failure counts. Session storage
// survives service worker restarts but not browser restarts.
const MAX_FAILURES = 3;

async function readSession() {
  const data = await chrome.storage.session.get(["pending", "failed"]);
  return { pending: data.pending || {}, failed: data.failed || {} };
}

// True only if the tab that queued this block still holds the job.
async function isAlive(owner, handle) {
  if (!owner) return false;
  try {
    const resp = await chrome.tabs.sendMessage(
      owner.tabId,
      { type: "has_job", handle },
      { documentId: owner.documentId },
    );
    return !!resp?.has;
  } catch {
    return false; // tab closed, reloaded or navigated away
  }
}

function dropQueued(store, handle) {
  store.log = store.log.filter((e) => !(e.handle === handle && e.status === "queued"));
}

async function prunePending(store, pending) {
  for (const [handle, owner] of Object.entries(pending)) {
    if (!(await isAlive(owner, handle))) delete pending[handle];
  }
  store.log = store.log.filter((e) => e.status !== "queued" || Object.hasOwn(pending, e.handle));
}

async function writeStore(store, pending) {
  if (pending) {
    store.queue_len = Object.keys(pending).length;
    await chrome.storage.session.set({ pending });
  }
  await chrome.storage.local.set({ [STORAGE_KEY]: store });
  updateBadge(store);
}

function updateBadge(store) {
  if (!chrome.action) return;
  const cfg = store.settings || {};
  if (!cfg.enabled) {
    chrome.action.setBadgeText({ text: "OFF" });
    chrome.action.setBadgeBackgroundColor({ color: "#52525b" });
    return;
  }
  const count = cfg.dry_run ? store.dry_run_count : store.blocked_count;
  const text = count > 0 ? (count > 999 ? "999+" : String(count)) : "";
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: cfg.dry_run ? "#d97706" : "#dc2626" });
}

function enqueue(fn) {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

chrome.runtime.onInstalled.addListener(() => {
  enqueue(async () => {
    const call = await getEngine();
    const store = await readStore(call);
    updateBadge(store);
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string") return false;

  enqueue(async () => {
    const call = await getEngine();
    const store = await readStore(call);

    const { pending, failed } = await readSession();

    if (msg.type === "get_state") {
      await prunePending(store, pending);
      await writeStore(store, pending);
      return { ok: true, store };
    }

    if (msg.type === "eval_tweet") {
      const handle = String(msg.candidate?.handle || "").toLowerCase();
      const queued = await isAlive(pending[handle], handle);
      if (!queued) {
        delete pending[handle];
        dropQueued(store, handle);
      }
      const resp = call(OP.EVAL_TWEET, { store, candidate: msg.candidate });
      if (!resp) return { ok: false, error: "eval_failed" };
      const d = resp.decision;
      if (d.action === "block") {
        if (queued || failed[d.handle] >= MAX_FAILURES) {
          // The log may have been cleared, or the block keeps failing.
          dropQueued(resp.store, d.handle);
          d.action = d.hide ? "hide_only" : "ignore";
          d.reason = queued ? "already_queued" : "gave_up";
        } else {
          pending[d.handle] = { tabId: sender.tab.id, documentId: sender.documentId };
        }
      }
      await writeStore(resp.store, pending);
      return { ok: true, decision: d };
    }

    // Asked right before each block: settings may have changed since queueing.
    if (msg.type === "may_block") {
      const cfg = store.settings;
      const allowed = cfg.enabled && !cfg.dry_run && !cfg.allowlist.includes(msg.handle);
      if (!allowed) {
        delete pending[msg.handle];
        dropQueued(store, msg.handle);
        await writeStore(store, pending);
      }
      return { ok: true, allowed };
    }

    if (msg.type === "record_outcome") {
      const next = call(OP.RECORD_OUTCOME, { store, outcome: msg.outcome });
      if (!next) return { ok: false, error: "outcome_failed" };
      const handle = msg.outcome.handle;
      delete pending[handle];
      if (msg.outcome.status === "failed") failed[handle] = (failed[handle] || 0) + 1;
      else delete failed[handle];
      await chrome.storage.session.set({ failed });
      await writeStore(next, pending);
      return { ok: true, store: next };
    }

    if (msg.type === "cmd") {
      const cmd = typeof msg.payload === "string" ? JSON.parse(msg.payload) : msg.payload;
      const next = call(OP.APPLY_CMD, { store, cmd });
      if (!next) return { ok: false, error: "cmd_failed" };
      await writeStore(next);
      return { ok: true, store: next };
    }

    return { ok: false, error: "unknown_type" };
  })
    .then((res) => sendResponse(res))
    .catch((err) => {
      console.error("bloodblock background error:", err);
      sendResponse({ ok: false, error: String(err) });
    });

  return true;
});
