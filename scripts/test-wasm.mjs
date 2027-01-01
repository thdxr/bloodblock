// Headless verification of the compiled `extension/bloodblock.wasm` module:
// - 0 WASM imports
// - `bb_call` engine ABI (default store, eval_tweet, record_outcome, apply_cmd, match_test, buffer growth)
// - `bw_call` blood-web popup island ABI (INIT, OPEN, COMMIT -> valid BWOP v4 stream)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const te = new TextEncoder();
const td = new TextDecoder("utf-8");

const bytes = readFileSync("extension/bloodblock.wasm");
const mod = await WebAssembly.compile(bytes);
const imports = WebAssembly.Module.imports(mod);
assert.equal(imports.length, 0, `expected 0 WASM imports, got ${imports.length}`);

const inst = await WebAssembly.instantiate(mod, {});
const ex = inst.exports;
if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();
assert.equal(typeof ex.bb_call, "function");
assert.equal(typeof ex.bw_call, "function");

// --- 1. Test bb_call engine (start with tiny outCap to exercise buffer growth) ---
let inCap = 64;
let outCap = 16;
let inPtr = ex.blood_alloc(inCap, 16) >>> 0;
let outPtr = ex.blood_alloc(outCap, 16) >>> 0;

function bb(op, payload) {
  const input = payload === undefined ? new Uint8Array(0) : te.encode(JSON.stringify(payload));
  if (input.byteLength > inCap) {
    ex.blood_free(inPtr, inCap);
    inCap = Math.max(input.byteLength, inCap * 2);
    inPtr = ex.blood_alloc(inCap, 16) >>> 0;
  }
  if (input.byteLength > 0) new Uint8Array(ex.memory.buffer, inPtr, input.byteLength).set(input);
  let need = Number(ex.bb_call(op, inPtr, input.byteLength, outPtr, outCap));
  if (need > outCap) {
    ex.blood_free(outPtr, outCap);
    outCap = Math.max(need, outCap * 2);
    outPtr = ex.blood_alloc(outCap, 16) >>> 0;
    need = Number(ex.bb_call(op, inPtr, input.byteLength, outPtr, outCap));
  }
  assert.ok(need > 0, `bb_call(${op}) returned 0`);
  return JSON.parse(td.decode(new Uint8Array(ex.memory.buffer, outPtr, need)));
}

let store = bb(1);
assert.equal(store.settings.needle, "blood");
assert.equal(store.settings.enabled, true);

const ev = bb(2, {
  store,
  candidate: {
    handle: "forloopcodes",
    text: 'software i will genuinely pay for:\n\na browser extension that blocks every person having the string "blood" in their tweet',
    quote_text: "",
    tweet_id: "2138660563743887470",
    self_handle: "thdxr",
    ts: "15:36",
  },
});
assert.equal(ev.decision.action, "block");
assert.equal(ev.decision.handle, "forloopcodes");
assert.equal(ev.store.matched, 1);

store = bb(3, {
  store: ev.store,
  outcome: {
    handle: "forloopcodes",
    tweet_id: "2138660563743887470",
    snippet: ev.decision.snippet,
    status: "blocked",
    ts: "15:36",
    detail: "api",
  },
});
assert.equal(store.blocked_count, 1);
assert.deepEqual(store.blocked, ["forloopcodes"]);

store = bb(4, { store, cmd: { kind: "add_allow", flag: false, text: "@anomalyco", num: 0 } });
assert.deepEqual(store.settings.allowlist, ["anomalyco"]);

const mt = bb(5, { text: "rewritten in BLOOD", settings: store.settings });
assert.equal(mt.matched, true);

// --- 2. Test bw_call blood-web popup island ---
const h = ex.bw_call(0, 0n, 0, 0, 0, 0, 0); // INIT
assert.ok(h !== 0n, "bw_call INIT returned null handle");

// Encode OPEN payload: u32 len + "bloodblock" + u8(0) + u32(0)
const nameBytes = te.encode("bloodblock");
const openBuf = new Uint8Array(4 + nameBytes.length + 1 + 4);
const dv = new DataView(openBuf.buffer);
dv.setUint32(0, nameBytes.length, true);
openBuf.set(nameBytes, 4);
openBuf[4 + nameBytes.length] = 0;
dv.setUint32(4 + nameBytes.length + 1, 0, true);

const bwIn = ex.blood_alloc(openBuf.length, 16) >>> 0;
const bwOutCap = 32768;
const bwOut = ex.blood_alloc(bwOutCap, 16) >>> 0;
new Uint8Array(ex.memory.buffer, bwIn, openBuf.length).set(openBuf);

ex.bw_call(1, h, 1, bwIn, openBuf.length, bwOut, bwOutCap); // OPEN
const commitLen = Number(ex.bw_call(3, h, 1, 0, 0, bwOut, bwOutCap)); // COMMIT
assert.ok(commitLen > 24, `expected BWOP patch > 24 bytes, got ${commitLen}`);
const magic = new DataView(ex.memory.buffer, bwOut, 4).getUint32(0, true);
assert.equal(magic, 0x504f5742, "expected BWOP magic header");
const patchText = td.decode(new Uint8Array(ex.memory.buffer, bwOut, commitLen));
assert.ok(patchText.includes("bloodblock"), "expected popup patch to contain 'bloodblock'");
assert.ok(patchText.includes("ARMED"), "expected popup patch to contain 'ARMED'");
ex.bw_call(9, h, 1, 0, 0, bwOut, bwOutCap); // CLOSE

console.log(`ok: bloodblock.wasm (${bytes.byteLength} B, 0 imports) passed bb_call + bw_call checks`);
