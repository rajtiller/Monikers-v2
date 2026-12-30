import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const appSource = await readFile(new URL("../public/app.js", import.meta.url), "utf8");

function runApp({ href = "http://localhost:8888/", fetchImpl } = {}) {
  const loc = new URL(href);
  const listeners = new Map();
  const storage = new Map();
  const appEl = {
    innerHTML: "",
    contains: () => false,
    querySelector: () => null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  const fetched = [];
  const defaultFetch = async (url, init) => {
    if (String(url).includes("action=ping")) return { ok: true, json: async () => ({ ok: true }) };
    return { ok: false, status: 404, json: async () => ({ error: "No game with that code. It may be wrong or expired." }) };
  };
  const context = {
    URL,
    URLSearchParams,
    console,
    Math,
    Date,
    JSON,
    Map,
    Set,
    RegExp,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    parseInt,
    isNaN,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async (url, init) => {
      fetched.push({ url, init });
      return fetchImpl ? fetchImpl(url, init) : defaultFetch(url, init);
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    location: {
      origin: loc.origin,
      host: loc.host,
      pathname: loc.pathname,
      search: loc.search,
      protocol: loc.protocol,
      get href() { return loc.href; },
      set href(v) { loc.href = new URL(v, loc.href).href; },
    },
    document: {
      activeElement: null,
      visibilityState: "visible",
      getElementById: () => null,
      addEventListener: () => {},
      createElement: () => ({}),
      head: { appendChild: () => {} },
    },
    navigator: {},
    window: {
      WORD_BANK: ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"],
      scrollTo: () => {},
    },
  };
  context.document.getElementById = (id) => (id === "app" ? appEl : null);
  vm.runInNewContext(appSource, context, { filename: "public/app.js" });
  return { appEl, listeners, fetched, loc: context.location, storage };
}

const flush = () => new Promise((r) => setTimeout(r, 15));

test("join box uses normal keyboard with autocapitalize and keeps /api/room at root", async () => {
  const { appEl, fetched } = runApp({ href: "https://example.com/games/monikers/" });
  await flush();
  assert.equal(fetched[0].url, "/api/room?action=ping");
  assert.match(appEl.innerHTML, /id="join-code"/);
  assert.match(appEl.innerHTML, /type="text"/);
  assert.match(appEl.innerHTML, /autocapitalize="characters"/);
  assert.doesNotMatch(appEl.innerHTML, /inputmode="numeric"/);
  assert.doesNotMatch(appEl.innerHTML, /pattern="\[0-9\]\*"/);
  assert.doesNotMatch(appEl.innerHTML, /maxlength="4"/);
  assert.doesNotMatch(appEl.innerHTML, /4 letters/);
});

test("join form accepts lowercase, ignores spaces, and builds subfolder-safe uppercase URL", async () => {
  const { listeners, loc } = runApp({ href: "https://example.com/games/monikers/" });
  await flush();
  const submit = listeners.get("submit")[0];
  const input = { value: " a b c ", focus() {} };
  submit({
    preventDefault() {},
    target: { dataset: { joinCode: "" }, querySelector: () => input },
  });
  assert.equal(loc.href, "https://example.com/games/monikers/?room=ABC");
});

test("join form shows clear error for wrong length, digits, I, or O", async () => {
  const { appEl, listeners, loc } = runApp({ href: "https://example.com/games/monikers/" });
  await flush();
  const submit = listeners.get("submit")[0];
  for (const bad of ["AB", "ABCD", "AIO", "OAB", "123", "a1b"]) {
    const input = { value: bad, focus() {} };
    submit({
      preventDefault() {},
      target: { dataset: { joinCode: "" }, querySelector: () => input },
    });
    assert.equal(loc.href, "https://example.com/games/monikers/");
    assert.match(appEl.innerHTML, /Room codes are 3 letters \(no I or O\)\./);
  }
});

test("QR join link opens player join view with uppercase code from lowercase/spaced query", async () => {
  const { appEl, fetched } = runApp({
    href: "https://example.com/games/monikers/?room=a%20b%20c",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ code: "ABC", status: "lobby", dealt: 10, keep: 5, seed: 1, players: [] }),
    }),
  });
  await flush();
  assert.equal(fetched[0].url, "/api/room");
  assert.deepEqual(JSON.parse(fetched[0].init.body), { action: "lobby", code: "ABC" });
  assert.match(appEl.innerHTML, /room ABC/);
  assert.match(appEl.innerHTML, /id="p-name"/);
  assert.match(appEl.innerHTML, /href="\/games\/monikers\/"/);
});

test("invalid ?room= code shows clear error and does not call server", async () => {
  const { appEl, fetched } = runApp({ href: "https://example.com/games/monikers/?room=ABCD" });
  await flush();
  assert.equal(fetched.length, 0);
  assert.match(appEl.innerHTML, /isn&#39;t a valid room code/i);
  assert.match(appEl.innerHTML, /Room codes are 3 letters \(no I or O\)\./);
  assert.doesNotMatch(appEl.innerHTML, /id="p-name"/);
});

test("missing or expired ?room= code shows clear error message", async () => {
  const { appEl, fetched } = runApp({ href: "https://example.com/games/monikers/?room=ZZZ" });
  await flush();
  assert.equal(fetched[0].url, "/api/room");
  assert.match(appEl.innerHTML, /No game found with code ZZZ/);
  assert.match(appEl.innerHTML, /wrong or expired/i);
});

test("host QR url uses page origin and pathname for subfolder hosting", async () => {
  const { appEl, listeners, storage } = runApp({
    href: "https://example.com/games/monikers/",
    fetchImpl: async (url, init) => {
      if (String(url).includes("action=ping")) return { ok: true, json: async () => ({ ok: true }) };
      const body = JSON.parse(init.body);
      if (body.action === "create") return { ok: true, json: async () => ({ code: "KLM", hostKey: "hk", status: "lobby", dealt: 10, keep: 5, seed: 9 }) };
      return { ok: true, json: async () => ({ code: "KLM", status: "lobby", dealt: 10, keep: 5, seed: 9, players: [] }) };
    },
  });
  await flush();
  const click = listeners.get("click")[0];
  const makeTarget = (action) => ({
    disabled: false,
    dataset: { action },
    textContent: "",
    insertAdjacentHTML() {},
    closest: () => null,
  });
  const newBtn = makeTarget("newGame");
  newBtn.closest = () => newBtn;
  click({ target: newBtn, preventDefault() {} });
  const openBtn = makeTarget("openRoom");
  openBtn.closest = () => openBtn;
  click({ target: openBtn, preventDefault() {} });
  await flush();
  assert.match(appEl.innerHTML, /data-url="https:\/\/example\.com\/games\/monikers\/\?room=KLM"/);
  assert.match(appEl.innerHTML, /class="room-code">KLM<\/div>/);
  assert.match(appEl.innerHTML, /example\.com\/games\/monikers\//);
  assert.ok(storage.get("monikers-v2-state").includes('"code":"KLM"'));
});
