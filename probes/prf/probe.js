// WebAuthn PRF probe, M1a + M1b. Plain JavaScript, no build. No ledger data.
// The only storage is one IndexedDB database holding test keys; localStorage, sessionStorage and
// cookies are never used.
//
// Safari consumes user activation per WebAuthn call, so every navigator.credentials call sits
// behind its own button and is the FIRST await of its click handler. Everything from IndexedDB is
// read once at page load and kept in memory.
"use strict";

const SALT_A = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const SALT_B = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
const SALT_WRAP = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + 3 * i);
const HKDF_INFO = new TextEncoder().encode("ln-web prf probe v1");

// The P-256 base point G in uncompressed form, 04 || Gx || Gy (SEC 2 section 2.4.2 / FIPS 186-4
// D.1.2.3). Any valid public point works for the deriveBits comparison.
const TEST_PUBLIC_KEY_HEX =
  "04" +
  "6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296" +
  "4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5";

const DB_NAME = "ln-web-prf-probe";
const STORE = "probe";
const RECORD_KEY = "state";

const results = {
  create: "pending",
  attachment: "unknown",
  prfEnabled: "unknown",
  evalA: "pending",
  repeatA: "pending",
  evalB: "pending",
  enroll: "pending",
  unlock: "pending",
  derive: "pending",
  extractable: "pending",
  export: "pending",
  markerAge: "unknown",
};

// The result tokens from before a reload are kept in the record (they are status words, never key
// material), so the line copied after Unlock covers the whole run in one line.
const PERSISTED_RESULTS = ["create", "attachment", "prfEnabled", "evalA", "repeatA", "evalB", "enroll"];

// state mirrors the IndexedDB record. credentialId, wrapped, iv, publicKey and digest are
// ArrayBuffers; firstSeen and lastSeen are milliseconds since the epoch; results holds the
// PERSISTED_RESULTS tokens.
let state = {};
let db = null;
let digestA = null;

const $ = (id) => document.getElementById(id);

function base64url(buffer) {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function isBinary(value) {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

// toPlain converts client extension results to JSON-safe data. Binary values become base64url
// when redact is false, and only their length when redact is true (PRF output is never shown).
function toPlain(value, redact) {
  if (isBinary(value)) {
    const buffer = value instanceof ArrayBuffer ? value : value.buffer;
    return redact ? `<${buffer.byteLength} bytes>` : base64url(buffer);
  }
  if (Array.isArray(value)) return value.map((item) => toPlain(item, redact));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = toPlain(item, redact);
    return out;
  }
  return value;
}

async function sha256(buffer) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buffer));
}

function hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// fingerprint is a short display value only; comparisons use the full digest.
function fingerprint(digest) {
  return hex(digest.slice(0, 4));
}

function sameBytes(first, second) {
  const a = new Uint8Array(first);
  const b = new Uint8Array(second);
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

function describeError(error) {
  const name = error && error.name ? error.name : "Error";
  const message = error && error.message ? error.message : String(error);
  return { name, message };
}

function setStatus(id, text, ok) {
  const cell = $(`${id}-status`);
  cell.textContent = text;
  cell.className = ok === undefined ? "status" : ok ? "status ok" : "status bad";
}

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

function buildLine() {
  const r = results;
  return [
    "ln-web prf probe v1",
    new Date().toISOString(),
    `ua=${navigator.userAgent}`,
    `create=${r.create} attachment=${r.attachment} prf.enabled=${r.prfEnabled}`,
    `evalA=${r.evalA}`,
    `repeatA=${r.repeatA}`,
    `evalB=${r.evalB}`,
    `enroll=${r.enroll} unlock=${r.unlock} derive=${r.derive} extractable=${r.extractable} ` +
      `export=${r.export} marker.age=${r.markerAge}`,
  ].join(" | ");
}

function updateSummary() {
  const line = buildLine();
  $("summary").textContent = line;
  $("summary-text").value = line;
  return line;
}

// ---- IndexedDB (read once at load, written from handlers after their WebAuthn call) ----

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("database open blocked"));
  });
}

function readRecord() {
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE, "readonly").objectStore(STORE).get(RECORD_KEY);
    request.onsuccess = () => resolve(request.result || {});
    request.onerror = () => reject(request.error);
  });
}

function writeRecord(record) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, "readwrite");
    transaction.objectStore(STORE).put(record, RECORD_KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

async function saveState(patch) {
  state = { ...state, ...patch };
  if (db) await writeRecord(state);
}

function deleteDatabase() {
  return new Promise((resolve, reject) => {
    if (db) db.close();
    db = null;
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("database delete blocked by another tab"));
  });
}

// ---- Marker (Safari storage observation) ----

function humanAge(milliseconds) {
  let seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const days = Math.floor(seconds / 86400);
  seconds -= days * 86400;
  const hours = Math.floor(seconds / 3600);
  seconds -= hours * 3600;
  const minutes = Math.floor(seconds / 60);
  seconds -= minutes * 60;
  return `${days} d ${hours} h ${minutes} m ${seconds} s`;
}

function showMarker(now, previous) {
  const first = state.firstSeen;
  $("first-seen").textContent = new Date(first).toISOString();
  results.markerAge = `${Math.floor((now - first) / 1000)}s`;
  if (previous === undefined) {
    $("marker").textContent =
      "No earlier marker found: this is the first visit, or the browser cleared this site's storage.";
    return;
  }
  $("marker").textContent =
    `First seen ${humanAge(now - first)} ago. Previous visit ${humanAge(now - previous)} ago ` +
    `(${new Date(previous).toISOString()}).`;
}

function showStored() {
  const credential = state.credentialId ? "yes" : "no";
  const enrolled = state.wrapped ? "yes" : "no";
  $("stored").textContent = `Stored credential: ${credential}. Key chain enrolled: ${enrolled}.`;
}

// ---- WebAuthn and the key chain ----

async function create() {
  if (!window.PublicKeyCredential || !navigator.credentials) {
    throw new Error("WebAuthn (PublicKeyCredential) is not available in this context");
  }
  const credential = await navigator.credentials.create({
    publicKey: {
      rp: { name: "ln-web PRF probe" },
      user: { id: randomBytes(16), name: "ln-web-prf-probe", displayName: "ln-web PRF probe" },
      challenge: randomBytes(32),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: {
        residentKey: "required",
        requireResidentKey: true,
        userVerification: "required",
      },
      extensions: { prf: {} },
    },
  });
  if (!credential) throw new Error("no credential returned");
  const extensions = credential.getClientExtensionResults();
  results.attachment = credential.authenticatorAttachment || "unknown";
  results.prfEnabled = String(Boolean(extensions.prf && extensions.prf.enabled === true));
  $("diagnostics").textContent = JSON.stringify(
    { authenticatorAttachment: credential.authenticatorAttachment, clientExtensionResults: toPlain(extensions, true) },
    null,
    2,
  );
  // A new credential invalidates any earlier enrollment.
  state = { firstSeen: state.firstSeen, lastSeen: state.lastSeen, credentialId: credential.rawId };
  if (db) await writeRecord(state);
  showStored();
}

// getPrf calls navigator.credentials.get and returns the PRF output as an ArrayBuffer. It must be
// the first await of the click handler that calls it, so it does only synchronous work before get.
async function getPrf(salt) {
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: randomBytes(32),
      allowCredentials: [{ type: "public-key", id: state.credentialId }],
      userVerification: "required",
      extensions: { prf: { eval: { first: salt } } },
    },
  });
  if (!assertion) throw new Error("no assertion returned");
  const extensions = assertion.getClientExtensionResults();
  if (!extensions.prf) throw new Error("prf missing from client extension results");
  const first = extensions.prf.results && extensions.prf.results.first;
  if (!first) throw new Error("prf.results.first missing");
  return first instanceof ArrayBuffer ? first : first.buffer.slice(first.byteOffset, first.byteOffset + first.byteLength);
}

function requireCredential() {
  if (!state.credentialId) throw new Error("no credential: create the passkey first");
}

async function evaluate(salt) {
  requireCredential();
  const output = await getPrf(salt);
  const digest = await sha256(output);

  return { length: output.byteLength, digest };
}

async function deriveWrappingKey(prfOutput) {
  const material = await crypto.subtle.importKey("raw", prfOutput, "HKDF", false, ["deriveKey"]);

  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: HKDF_INFO },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["wrapKey", "unwrapKey"],
  );
}

async function importTestPublicKey() {
  const raw = Uint8Array.from(TEST_PUBLIC_KEY_HEX.match(/../g), (pair) => parseInt(pair, 16));

  return crypto.subtle.importKey("raw", raw, { name: "ECDH", namedCurve: "P-256" }, true, []);
}

async function derivedDigest(privateKey) {
  const testPublic = await importTestPublicKey();
  const bits = await crypto.subtle.deriveBits({ name: "ECDH", public: testPublic }, privateKey, 256);

  return sha256(bits);
}

async function enroll() {
  requireCredential();
  let prfOutput = await getPrf(SALT_WRAP);
  const wrappingKey = await deriveWrappingKey(prfOutput);
  prfOutput = null;
  // The private key is extractable only so it can be wrapped once; no reference survives this call.
  let pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const digest = await derivedDigest(pair.privateKey);
  const iv = randomBytes(12);
  const wrapped = await crypto.subtle.wrapKey("pkcs8", pair.privateKey, wrappingKey, { name: "AES-GCM", iv });
  const publicKey = await crypto.subtle.exportKey("raw", pair.publicKey);
  pair = null;
  await saveState({ wrapped, iv: iv.buffer, publicKey, digest: digest.buffer });
  showStored();
}

async function expectRefusal(format, key) {
  try {
    await crypto.subtle.exportKey(format, key);
  } catch (error) {
    return describeError(error).name;
  }

  return null;
}

async function unlock() {
  if (!state.wrapped) throw new Error("no enrolled key chain: run enroll first");
  requireCredential();
  let prfOutput = await getPrf(SALT_WRAP);
  const wrappingKey = await deriveWrappingKey(prfOutput);
  prfOutput = null;
  const key = await crypto.subtle.unwrapKey(
    "pkcs8",
    state.wrapped,
    wrappingKey,
    { name: "AES-GCM", iv: state.iv },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  results.unlock = "ok";
  const digest = await derivedDigest(key);
  const match = sameBytes(digest, state.digest);
  results.derive = match ? "match" : "MISMATCH";
  results.extractable = String(key.extractable);
  const pkcs8 = await expectRefusal("pkcs8", key);
  const jwk = await expectRefusal("jwk", key);
  const refused = pkcs8 !== null && jwk !== null;
  results.export = refused ? "refused" : "ALLOWED (bad)";
  const good = match && key.extractable === false && refused;
  setStatus(
    "unlock",
    `derive=${results.derive}, extractable=${results.extractable}, export=${results.export} ` +
      `(pkcs8: ${pkcs8 || "allowed"}, jwk: ${jwk || "allowed"})`,
    good,
  );
}

function stepKey(id) {
  return {
    create: "create",
    "eval-a": "evalA",
    "repeat-a": "repeatA",
    "eval-b": "evalB",
    enroll: "enroll",
    unlock: "unlock",
  }[id];
}

function wire(id, action) {
  const button = $(id);
  button.addEventListener("click", async () => {
    button.disabled = true;
    // data-busy stays set until the step's results are stored, so a reload cannot cut the write.
    document.body.dataset.busy = id;
    try {
      await action();
    } catch (error) {
      const { name, message } = describeError(error);
      setStatus(id, `${name}: ${message}`, false);
      results[stepKey(id)] = `err:${name}`;
      button.disabled = false;
    }
    updateSummary();
    if (db) {
      const persisted = Object.fromEntries(PERSISTED_RESULTS.map((key) => [key, results[key]]));
      await saveState({ results: persisted }).catch(() => {});
    }
    delete document.body.dataset.busy;
  });
}

function enable(id) {
  $(id).disabled = false;
}

function wireSteps() {
  wire("create", async () => {
    await create();
    results.create = "ok";
    // A new credential starts a new run: tokens restored from an earlier run no longer apply.
    for (const key of ["evalA", "repeatA", "evalB", "enroll", "unlock", "derive", "extractable", "export"]) {
      results[key] = "pending";
    }
    const enabled = results.prfEnabled === "true";
    setStatus("create", `ok, attachment=${results.attachment}, prf.enabled=${enabled}`, enabled);
    enable("eval-a");
    enable("enroll");
  });

  wire("eval-a", async () => {
    const out = await evaluate(SALT_A);
    digestA = out.digest;
    results.evalA = `${out.length}B`;
    setStatus("eval-a", `${out.length} bytes, fingerprint ${fingerprint(out.digest)}`, out.length === 32);
    enable("repeat-a");
    enable("eval-b");
  });

  wire("repeat-a", async () => {
    const out = await evaluate(SALT_A);
    const same = sameBytes(out.digest, digestA);
    results.repeatA = same ? "identical" : "DIFFERENT";
    setStatus("repeat-a", `${results.repeatA} (fingerprint ${fingerprint(out.digest)})`, same);
  });

  wire("eval-b", async () => {
    const out = await evaluate(SALT_B);
    const differs = !sameBytes(out.digest, digestA);
    results.evalB = differs ? "differs" : "SAME (bad)";
    setStatus("eval-b", `${results.evalB} (fingerprint ${fingerprint(out.digest)})`, differs);
  });

  wire("enroll", async () => {
    await enroll();
    results.enroll = "ok";
    setStatus("enroll", "enrolled, now reload the page", true);
    enable("unlock");
  });

  wire("unlock", async () => {
    await unlock();
    enable("unlock");
  });

  $("reset").addEventListener("click", async () => {
    try {
      await deleteDatabase();
      location.reload();
    } catch (error) {
      $("stored").textContent = `Reset failed: ${describeError(error).name}: ${describeError(error).message}`;
    }
  });

  $("copy").addEventListener("click", async () => {
    const line = updateSummary();
    try {
      await navigator.clipboard.writeText(line);
      $("copy-status").textContent = "copied";
    } catch (error) {
      $("copy-status").textContent = `clipboard failed (${describeError(error).name}); copy from the box below`;
      $("summary-text").select();
    }
  });
}

async function loadState() {
  const now = Date.now();
  let previous;
  try {
    db = await openDatabase();
    state = await readRecord();
    previous = state.lastSeen;
    await saveState({ firstSeen: state.firstSeen === undefined ? now : state.firstSeen, lastSeen: now });
  } catch (error) {
    // No persistence: keep working in memory and say so.
    db = null;
    state = { firstSeen: now, lastSeen: now };
    $("marker").textContent = `IndexedDB unavailable (${describeError(error).name}); nothing is stored.`;
    enable("create");
    updateSummary();
    return;
  }
  showMarker(now, previous);
  showStored();
  if (state.results) {
    for (const key of PERSISTED_RESULTS) {
      if (typeof state.results[key] === "string") results[key] = state.results[key];
    }
  }
  if (state.credentialId) {
    enable("eval-a");
    enable("enroll");
    setStatus("create", "stored credential found; create again to replace it");
  }
  if (state.wrapped) {
    enable("unlock");
    setStatus("enroll", "enrolled earlier");
  }
  // Create stays disabled until the stored state is in memory, so a click cannot race the load.
  enable("create");
  updateSummary();
}

function init() {
  $("ua").textContent = navigator.userAgent;
  $("origin").textContent = location.origin;
  wireSteps();
  updateSummary();
  loadState().catch((error) => {
    enable("create");
    $("marker").textContent = `Load failed: ${describeError(error).name}: ${describeError(error).message}`;
  });
}

init();
