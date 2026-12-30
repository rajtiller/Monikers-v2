import assert from "node:assert/strict";
import { test } from "node:test";
import { BLOCKED_CODES, CODE_CHARS, CODE_LENGTH, handle } from "../netlify/lib/rooms.mjs";
import { memoryStore } from "../scripts/dev-server.mjs";

const ROOM_TTL_MS = 1000 * 60 * 60 * 24;
const ALL_LETTERS = (() => {
  const out = [];
  for (const a of CODE_CHARS) {
    for (const b of CODE_CHARS) {
      for (const c of CODE_CHARS) out.push(a + b + c);
    }
  }
  return out;
})();

async function call(store, payload, method = "POST") {
  const url = method === "GET"
    ? `http://localhost:8888/api/room?${new URLSearchParams(payload)}`
    : "http://localhost:8888/api/room";
  const req = new Request(url, {
    method,
    headers: method === "POST" ? { "content-type": "application/json" } : {},
    body: method === "POST" ? JSON.stringify(payload) : undefined,
  });
  const res = await handle(req, store);
  return { status: res.status, data: await res.json() };
}

function charRnd(ch) {
  const idx = CODE_CHARS.indexOf(ch);
  assert.ok(idx >= 0, `char ${ch} not in CODE_CHARS`);
  return (idx + 0.1) / CODE_CHARS.length;
}

function withRandomSequence(values, fn) {
  const orig = Math.random;
  let i = 0;
  Math.random = () => {
    const v = i < values.length ? values[i++] : orig();
    return v;
  };
  return Promise.resolve().then(fn).finally(() => { Math.random = orig; });
}

function createAsyncStore({ delayMs = 0, pageSize = 0 } = {}) {
  const data = new Map();
  const calls = [];
  const pause = () => (delayMs ? new Promise((r) => setTimeout(r, delayMs)) : Promise.resolve());
  return {
    data,
    calls,
    async get(key) {
      await pause();
      return data.has(key) ? structuredClone(data.get(key)) : null;
    },
    async setJSON(key, value, opts = {}) {
      await pause();
      calls.push({ op: "setJSON", key, opts });
      if (opts.onlyIfNew && data.has(key)) return { modified: false };
      data.set(key, structuredClone(value));
      return { modified: true };
    },
    async list({ prefix = "", cursor } = {}) {
      await pause();
      const keys = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
      if (!pageSize) return { blobs: keys.map((key) => ({ key })) };
      const start = cursor ? Number(cursor) : 0;
      const slice = keys.slice(start, start + pageSize);
      const next = start + pageSize < keys.length ? String(start + pageSize) : undefined;
      return { blobs: slice.map((key) => ({ key })), ...(next ? { cursor: next } : {}) };
    },
    async delete(key) {
      await pause();
      calls.push({ op: "delete", key });
      data.delete(key);
    },
  };
}

test("room code constants are 3 letters A-Z without I and O (13,824 codes)", () => {
  assert.equal(CODE_CHARS, "ABCDEFGHJKLMNPQRSTUVWXYZ");
  assert.equal(CODE_CHARS.length, 24);
  assert.equal(CODE_LENGTH, 3);
  assert.equal(CODE_CHARS.length ** CODE_LENGTH, 13_824);
  assert.equal(CODE_CHARS.includes("I"), false);
  assert.equal(CODE_CHARS.includes("O"), false);
  for (const bad of BLOCKED_CODES) {
    assert.equal(bad.length, 3, `blocked code ${bad} should have length 3`);
    for (const ch of bad) {
      assert.ok(CODE_CHARS.includes(ch), `blocked code ${bad} contains disallowed char ${ch}`);
    }
  }
});

test("create skips offensive codes", async () => {
  const store = createAsyncStore();
  // First tries "ASS", then "SEX", then "ABC".
  const seq = [
    charRnd("A"), charRnd("S"), charRnd("S"),
    charRnd("S"), charRnd("E"), charRnd("X"),
    charRnd("A"), charRnd("B"), charRnd("C"),
    0.42,
  ];
  await withRandomSequence(seq, async () => {
    const res = await call(store, { action: "create" });
    assert.equal(res.status, 200);
    assert.equal(res.data.code, "ABC");
  });
});

test("create outputs uppercase 3-letter codes and accepts lowercase and spaces", async () => {
  const store = createAsyncStore();
  const seq = [
    charRnd("A"), charRnd("B"), charRnd("C"), 0.1,
    charRnd("X"), charRnd("Y"), charRnd("Z"), 0.2,
  ];
  await withRandomSequence(seq, async () => {
    const r1 = await call(store, { action: "create", dealt: 6, keep: 3 });
    assert.equal(r1.status, 200);
    assert.equal(r1.data.code, "ABC");

    const r2 = await call(store, { action: "create", dealt: 6, keep: 3 });
    assert.equal(r2.status, 200);
    assert.equal(r2.data.code, "XYZ");

    const joined = await call(store, { action: "join", code: " a b c ", name: "Alice" });
    assert.equal(joined.status, 200);
    assert.equal(joined.data.room.code, "ABC");
    assert.equal(joined.data.player.name, "Alice");

    const me1 = await call(store, { action: "me", code: "abc", playerId: joined.data.player.id });
    assert.equal(me1.status, 200);
    assert.equal(me1.data.player.name, "Alice");
    assert.equal(me1.data.room.status, "lobby");

    const submitted = await call(store, {
      action: "submit",
      code: "ab c",
      playerId: joined.data.player.id,
      picks: ["Cat", "Dog", "Bird"],
    });
    assert.equal(submitted.status, 200);

    const me2 = await call(store, { action: "me", code: "AbC", playerId: joined.data.player.id });
    assert.equal(me2.status, 200);
    assert.deepEqual(me2.data.player.picks, ["Cat", "Dog", "Bird"]);

    const lobby = await call(store, { action: "lobby", code: "abc" }, "GET");
    assert.equal(lobby.status, 200);
    assert.equal(lobby.data.players[0].ready, true);

    const unsub = await call(store, { action: "unsubmit", code: "abc", playerId: joined.data.player.id });
    assert.equal(unsub.status, 200);
    assert.equal(unsub.data.player.picks, null);

    await call(store, {
      action: "submit",
      code: "abc",
      playerId: joined.data.player.id,
      picks: ["Cat", "Dog", "Fish"],
    });

    const started = await call(store, { action: "start", code: "abc", hostKey: r1.data.hostKey });
    assert.equal(started.status, 200);
    assert.equal(started.data.status, "started");

    const me3 = await call(store, { action: "me", code: "abc", playerId: joined.data.player.id });
    assert.equal(me3.status, 200);
    assert.equal(me3.data.room.status, "started");

    const lobby2 = await call(store, { action: "lobby", code: "xyz" }, "GET");
    assert.equal(lobby2.status, 200);
    assert.equal(lobby2.data.players.length, 0);
  });

  const metaCreates = store.calls.filter((c) => c.op === "setJSON" && c.key.endsWith("/meta"));
  assert.ok(metaCreates.some((c) => c.key === "ABC/meta" && c.opts.onlyIfNew === true));
  assert.ok(metaCreates.some((c) => c.key === "XYZ/meta" && c.opts.onlyIfNew === true));
});

test("wrong, invalid (incl. I, O, numbers, 4 letters), and expired codes return clear 404 messages", async () => {
  const store = createAsyncStore();
  await store.setJSON("EXP/meta", {
    code: "EXP",
    hostKey: "old-host",
    dealt: 10,
    keep: 5,
    seed: 1,
    status: "lobby",
    created: Date.now() - ROOM_TTL_MS - 1000,
  });

  for (const bad of ["AB", "ABCD", "AIO", "OAB", "123", "A1B", ""]) {
    const res = await call(store, { action: "lobby", code: bad });
    assert.equal(res.status, 404, `expected 404 for ${JSON.stringify(bad)}`);
    assert.match(res.data.error, /3 letters \(no I or O\)/i);
  }

  const missing = await call(store, { action: "lobby", code: "ZZZ" });
  assert.equal(missing.status, 404);
  assert.match(missing.data.error, /wrong or expired/i);

  const expired = await call(store, { action: "lobby", code: "EXP" });
  assert.equal(expired.status, 404);
  assert.match(expired.data.error, /wrong or expired/i);
});

test("expired room code becomes free again with no leftover data", async () => {
  const store = createAsyncStore({ pageSize: 2 });
  const oldCreated = Date.now() - ROOM_TTL_MS - 60_000;
  await store.setJSON("KLM/meta", {
    code: "KLM",
    hostKey: "old-host",
    dealt: 10,
    keep: 5,
    seed: 123,
    status: "lobby",
    created: oldCreated,
  });
  await store.setJSON("KLM/p/old-player", { id: "old-player", name: "Alice", hand: 0, picks: ["Old"], joined: oldCreated });
  await store.setJSON("KLM/name/alice", { name: "Alice" });
  await store.setJSON("KLM/hand/0", { name: "Alice" });

  await withRandomSequence([charRnd("K"), charRnd("L"), charRnd("M"), 0.5], async () => {
    const created = await call(store, { action: "create", dealt: 8, keep: 4 });
    assert.equal(created.status, 200);
    assert.equal(created.data.code, "KLM");
    assert.notEqual(created.data.hostKey, "old-host");

    const keys = [...store.data.keys()].filter((k) => k.startsWith("KLM/"));
    assert.deepEqual(keys, ["KLM/meta"]);

    const oldMe = await call(store, { action: "me", code: "KLM", playerId: "old-player" });
    assert.equal(oldMe.status, 404);

    const joined = await call(store, { action: "join", code: "KLM", name: "Alice" });
    assert.equal(joined.status, 200);
    assert.equal(joined.data.player.hand, 0);
    assert.equal(joined.data.player.picks, null);
  });
});

// The first room code picked is `code`; later picks are random as usual.
async function withForcedCodes([code], fn) {
  const random = Math.random;
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const queue = [...code].map((ch) => (letters.indexOf(ch) + 0.5) / letters.length);
  Math.random = () => (queue.length ? queue.shift() : random());
  try { return await fn(); } finally { Math.random = random; }
}

test("closing a room deletes its data and rests the code before reuse", async () => {
  const store = memoryStore();
  const created = await call(store, { action: "create" });
  const { code, hostKey } = created.data;
  await call(store, { action: "join", code, name: "Bob" });

  const denied = await call(store, { action: "close", code, hostKey: "wrong" });
  assert.equal(denied.status, 403);

  const closed = await call(store, { action: "close", code, hostKey });
  assert.equal(closed.status, 200);

  const { blobs } = await store.list({ prefix: `${code}/` });
  assert.deepEqual(blobs.map((b) => b.key), [`${code}/meta`]);

  const lobby = await call(store, { action: "lobby", code });
  assert.equal(lobby.status, 404);

  await withForcedCodes([code], async () => {
    // A late join from the old room lands while the code is resting.
    await store.setJSON(`${code}/p/late`, { id: "late", name: "Late", joined: 1 });
    const early = await call(store, { action: "create" });
    assert.notEqual(early.data.code, code);
  });
  const meta = await store.get(`${code}/meta`, { type: "json" });
  await store.setJSON(`${code}/meta`, { ...meta, closed: Date.now() - 3 * 60 * 1000 });
  await withForcedCodes([code], async () => {
    const reused = await call(store, { action: "create" });
    assert.equal(reused.data.code, code);
    assert.deepEqual((await store.list({ prefix: `${code}/p/` })).blobs, []);
  });
});

test("create finds the last non-blocked code and returns 503 when full", async () => {
  const store = createAsyncStore({ pageSize: 1000 });
  const now = Date.now();
  const allowed = ALL_LETTERS.filter((c) => !BLOCKED_CODES.has(c));
  const lastFree = allowed[allowed.length - 1];
  for (const code of allowed.slice(0, -1)) {
    store.data.set(`${code}/meta`, { code, hostKey: `h-${code}`, dealt: 10, keep: 5, seed: 1, status: "lobby", created: now });
  }

  // Only lastFree is available (all blocked codes must be skipped).
  const last = await call(store, { action: "create" });
  assert.equal(last.status, 200);
  assert.equal(last.data.code, lastFree);
  assert.equal(BLOCKED_CODES.has(last.data.code), false);

  // Now every allowed code is active; blocked codes must never be handed out.
  const full = await call(store, { action: "create" });
  assert.equal(full.status, 503);
  assert.match(full.data.error, /all room codes|currently in use|try again/i);
});

test("create reclaims an expired room when all other allowed codes are active", async () => {
  const store = createAsyncStore();
  const now = Date.now();
  const allowed = ALL_LETTERS.filter((c) => !BLOCKED_CODES.has(c));
  for (const code of allowed) {
    const created = code === "MNP" ? now - ROOM_TTL_MS - 1000 : now;
    store.data.set(`${code}/meta`, { code, hostKey: `h-${code}`, dealt: 10, keep: 5, seed: 1, status: "lobby", created });
  }
  store.data.set("MNP/p/stale", { id: "stale", name: "Ghost", hand: 0, picks: ["X"], joined: now - ROOM_TTL_MS - 1000 });

  const reclaimed = await call(store, { action: "create" });
  assert.equal(reclaimed.status, 200);
  assert.equal(reclaimed.data.code, "MNP");
  assert.equal(store.data.has("MNP/p/stale"), false);
});

test("simultaneous room creates hitting the same code never share a room", async () => {
  const store = createAsyncStore({ delayMs: 2 });
  const orig = Math.random;
  let count = 0;
  const target = [charRnd("Q"), charRnd("R"), charRnd("S")];
  Math.random = () => {
    if (count < 15) return target[count++ % 3];
    return orig();
  };
  try {
    const results = await Promise.all(Array.from({ length: 5 }, () => call(store, { action: "create" })));
    for (const r of results) {
      assert.equal(r.status, 200);
      assert.match(r.data.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ]{3}$/);
      assert.equal(BLOCKED_CODES.has(r.data.code), false);
    }
    assert.equal(new Set(results.map((r) => r.data.code)).size, 5);
    assert.equal(new Set(results.map((r) => r.data.hostKey)).size, 5);
  } finally {
    Math.random = orig;
  }
});

test("simultaneous creates reclaiming the same expired room never wipe each other", async () => {
  const store = createAsyncStore({ delayMs: 2 });
  const old = Date.now() - ROOM_TTL_MS - 5000;
  await store.setJSON("WXY/meta", { code: "WXY", hostKey: "old", dealt: 10, keep: 5, seed: 1, status: "lobby", created: old });
  await store.setJSON("WXY/p/old", { id: "old", name: "Old", hand: 0, picks: ["A"], joined: old });
  await store.setJSON("WXY/name/old", { name: "Old" });

  const orig = Math.random;
  let calls = 0;
  const target = [charRnd("W"), charRnd("X"), charRnd("Y")];
  Math.random = () => (calls < 9 ? target[calls++ % 3] : orig());
  try {
    const results = await Promise.all(Array.from({ length: 3 }, () => call(store, { action: "create" })));
    const codes = results.map((r) => r.data.code);
    assert.equal(new Set(codes).size, 3);
    for (const r of results) {
      assert.equal(r.status, 200);
      const meta = await store.get(`${r.data.code}/meta`);
      assert.equal(meta.hostKey, r.data.hostKey);
    }
    assert.equal(store.data.has("WXY/p/old"), false);
    assert.equal(store.data.has("WXY/name/old"), false);
  } finally {
    Math.random = orig;
  }
});
