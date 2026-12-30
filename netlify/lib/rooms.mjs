// Room logic for joining a game from several devices.
// Storage is any object with the Netlify Blobs store methods used below
// (get, setJSON, list, delete), so it can be tested with an in-memory store.
//
// Keys, per room CODE:
//   CODE/meta          room settings and status, written only by the host
//   CODE/p/<id>        one player: name, hand index, picks
//   CODE/name/<name>   reserves a lower-cased name (created only if new)
//   CODE/hand/<n>      reserves a hand index (created only if new)
// Each player writes only their own keys, so simultaneous joins and picks never overwrite each other.

export const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // 24 letters, A-Z without I and O
export const CODE_LENGTH = 3;
// Codes that spell something awkward to read out to a room. They are never generated.
export const BLOCKED_CODES = new Set([
  "ASS", "AZZ", "BCH", "BJS", "BUM", "CNT", "CRP", "CUM", "DAM", "DED",
  "DUM", "DYK", "FAG", "FAP", "FAT", "FCK", "FGT", "FKN", "FKU", "FUC",
  "FUK", "FUQ", "FUX", "GAY", "JAP", "JEW", "JZZ", "KKK", "KMS", "KNT",
  "KYK", "KYS", "LSD", "MUF", "NAZ", "NGA", "NGG", "NGR", "PEE", "PMS",
  "PNS", "PSS", "PUS", "RPE", "SEX", "SHT", "SLT", "SMD", "STD", "STF",
  "SUC", "SUK", "SUX", "TWT", "VAG", "WHR", "WTF", "XXX",
]);
const CODE_SPACE = CODE_CHARS.length ** CODE_LENGTH;
const CODE_UPPER = CODE_CHARS === CODE_CHARS.toUpperCase();
const CODE_NUMERIC = /^[0-9]+$/.test(CODE_CHARS);
const CODE_LABEL = CODE_NUMERIC ? "numbers" : "letters";
const CODE_MISSING_LETTERS = CODE_UPPER && !CODE_NUMERIC
  ? [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].filter((ch) => !CODE_CHARS.includes(ch))
  : [];
const codeHint = () => {
  const detail = CODE_MISSING_LETTERS.length
    ? ` (no ${CODE_MISSING_LETTERS.length <= 2 ? CODE_MISSING_LETTERS.join(" or ") : CODE_MISSING_LETTERS.join(", ")})`
    : "";
  return `Room codes are ${CODE_LENGTH} ${CODE_LABEL}${detail}.`;
};
const MAX_RANDOM_ATTEMPTS = 25;
const MAX_EXHAUSTIVE_SPACE = 20_000;
const ROOM_TTL_MS = 1000 * 60 * 60 * 24; // rooms are ignored after a day
const CLOSED_CODE_REST_MS = 1000 * 60 * 2; // a closed room keeps its code this long, so late requests can't reach a new room
const RECLAIM_LOCK_MS = 1000 * 30; // ignore a reclaim lock if a creator likely crashed

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const CODE_VALID_RE = new RegExp(`^[${escapeRegExp(CODE_CHARS)}]{${CODE_LENGTH}}$`);

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
const fail = (status, error) => json({ error }, status);

const randomCode = () => {
  for (let i = 0; i < 100; i++) {
    const code = Array.from({ length: CODE_LENGTH }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join("");
    if (!BLOCKED_CODES.has(code)) return code;
  }
  return Array.from({ length: CODE_LENGTH }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join("");
};
const cleanCode = (c) => {
  const raw = String(c ?? "").replace(/\s+/g, "");
  return CODE_UPPER ? raw.toUpperCase() : raw;
};
const isValidCode = (c) => CODE_VALID_RE.test(c);
const isAllowedCode = (c) => isValidCode(c) && !BLOCKED_CODES.has(c);
const isRoomInUse = (meta, now = Date.now()) =>
  Boolean(meta && meta.status !== "closed" && now - meta.created < ROOM_TTL_MS);
const isResting = (meta, now = Date.now()) =>
  Boolean(meta && meta.status === "closed" && now - (meta.closed ?? 0) < CLOSED_CODE_REST_MS);
const cleanText = (s, max) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const clampInt = (v, lo, hi, dflt) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

function allCodes() {
  const codes = [];
  const step = (prefix) => {
    if (prefix.length === CODE_LENGTH) { codes.push(prefix); return; }
    for (const ch of CODE_CHARS) step(prefix + ch);
  };
  step("");
  return codes;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function listAllBlobs(store, opts = {}) {
  const blobs = [];
  let cursor;
  do {
    const res = await store.list(cursor ? { ...opts, cursor } : opts);
    blobs.push(...res.blobs);
    cursor = res.cursor;
  } while (cursor);
  return blobs;
}

async function deleteRoomData(store, code) {
  const blobs = await listAllBlobs(store, { prefix: `${code}/` });
  const metaKey = `${code}/meta`;
  // Remove all other room keys before meta so no concurrent creator can claim
  // this code via onlyIfNew while stale data from the old room still exists.
  const otherKeys = blobs.map((b) => b.key).filter((k) => k !== metaKey);
  await Promise.all(otherKeys.map((k) => store.delete(k)));
  await store.delete(metaKey);
}

async function tryClaimCode(store, code, input) {
  if (!isAllowedCode(code)) return null;
  const now = Date.now();
  const metaKey = `${code}/meta`;
  const meta = {
    code,
    hostKey: crypto.randomUUID(),
    dealt: clampInt(input.dealt, 1, 30, 10),
    keep: clampInt(input.keep, 1, 30, 5),
    seed: Math.floor(Math.random() * 2 ** 31),
    status: "lobby",
    created: now,
  };

  // Atomic create so two simultaneous creators never end up with the same room.
  const claim = await store.setJSON(metaKey, meta, { onlyIfNew: true });
  if (claim.modified) return meta;

  const existing = await store.get(metaKey, { type: "json" });
  if (!existing) {
    const retry = await store.setJSON(metaKey, meta, { onlyIfNew: true });
    return retry.modified ? meta : null;
  }
  if (isRoomInUse(existing, now) || isResting(existing, now)) return null;

  // Serialize reclaiming an expired/closed room so creators never wipe each other's new room.
  const lockKey = `_reclaim/${code}`;
  let locked = await store.setJSON(lockKey, { owner: meta.hostKey, created: now }, { onlyIfNew: true });
  if (!locked.modified) {
    const curLock = await store.get(lockKey, { type: "json" });
    if (curLock && now - curLock.created < RECLAIM_LOCK_MS) return null;
    await store.delete(lockKey);
    locked = await store.setJSON(lockKey, { owner: meta.hostKey, created: now }, { onlyIfNew: true });
    if (!locked.modified) return null;
  }
  try {
    const current = await store.get(metaKey, { type: "json" });
    if (current && (isRoomInUse(current) || isResting(current))) return null;
    await deleteRoomData(store, code);
    const reclaim = await store.setJSON(metaKey, meta, { onlyIfNew: true });
    return reclaim.modified ? meta : null;
  } finally {
    await store.delete(lockKey);
  }
}

async function createRoom(store, input) {
  const tried = new Set();
  for (let attempt = 0; attempt < MAX_RANDOM_ATTEMPTS; attempt++) {
    const code = randomCode();
    if (tried.has(code)) continue;
    tried.add(code);
    const meta = await tryClaimCode(store, code, input);
    if (meta) return meta;
  }

  // On a small code space, scan existing rooms so we still find the last free or expired code.
  if (CODE_SPACE <= MAX_EXHAUSTIVE_SPACE) {
    const blobs = await listAllBlobs(store);
    const existingCodes = new Set();
    for (const b of blobs) {
      const m = /^([^/]+)\/meta$/.exec(b.key);
      if (m && isValidCode(m[1])) existingCodes.add(m[1]);
    }
    const candidates = allCodes().filter((c) => isAllowedCode(c) && !tried.has(c));
    const empty = shuffle(candidates.filter((c) => !existingCodes.has(c)));
    const existing = shuffle(candidates.filter((c) => existingCodes.has(c)));
    for (const code of [...empty, ...existing]) {
      const meta = await tryClaimCode(store, code, input);
      if (meta) return meta;
    }
  }
  return null;
}

async function getRoom(store, code) {
  if (!isValidCode(code)) return null;
  const meta = await store.get(`${code}/meta`, { type: "json" });
  if (!isRoomInUse(meta)) return null;
  return meta;
}

async function listPlayers(store, code) {
  const blobs = await listAllBlobs(store, { prefix: `${code}/p/` });
  const players = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })));
  return players.filter(Boolean).sort((a, b) => a.joined - b.joined);
}

const publicRoom = (meta) => ({
  code: meta.code, status: meta.status, dealt: meta.dealt, keep: meta.keep, seed: meta.seed,
});

export async function handle(req, store) {
  let input = {};
  const url = new URL(req.url);
  if (req.method === "POST") {
    try { input = await req.json(); } catch { return fail(400, "Bad request"); }
  } else if (req.method === "GET") {
    input = Object.fromEntries(url.searchParams);
  } else {
    return fail(405, "Method not allowed");
  }

  const action = input.action;
  const code = cleanCode(input.code);

  if (action === "ping") return json({ ok: true });

  if (action === "create") {
    const meta = await createRoom(store, input);
    if (!meta) return fail(503, "All room codes are currently in use. Please try again in a bit.");
    return json({ ...publicRoom(meta), hostKey: meta.hostKey });
  }

  const meta = await getRoom(store, code);
  if (!meta) {
    return fail(404, isValidCode(code)
      ? "No game with that code. It may be wrong or expired."
      : codeHint());
  }

  switch (action) {
    case "lobby": {
      const players = await listPlayers(store, code);
      return json({
        ...publicRoom(meta),
        players: players.map((p) => ({ id: p.id, name: p.name, ready: Array.isArray(p.picks) })),
      });
    }

    case "join": {
      if (meta.status !== "lobby") return fail(409, "This game has already started");
      const name = cleanText(input.name, 20);
      if (!name) return fail(400, "Enter your name");
      const claim = await store.setJSON(`${code}/name/${encodeURIComponent(name.toLowerCase())}`, { name }, { onlyIfNew: true });
      if (!claim.modified) return fail(409, `Someone called "${name}" already joined. Try another name.`);
      // Take the lowest free hand so no two players are dealt the same cards.
      const { blobs } = await store.list({ prefix: `${code}/hand/` });
      let hand = blobs.length;
      while (!(await store.setJSON(`${code}/hand/${hand}`, { name }, { onlyIfNew: true })).modified) hand++;
      const player = { id: crypto.randomUUID(), name, hand, picks: null, joined: Date.now() };
      await store.setJSON(`${code}/p/${player.id}`, player);
      return json({ room: publicRoom(meta), player });
    }

    case "me": {
      const player = await store.get(`${code}/p/${cleanText(input.playerId, 64)}`, { type: "json" });
      if (!player) return fail(404, "You're no longer in this game");
      return json({ room: publicRoom(meta), player });
    }

    case "submit": {
      if (meta.status !== "lobby") return fail(409, "The game already started, so picks are locked");
      const key = `${code}/p/${cleanText(input.playerId, 64)}`;
      const player = await store.get(key, { type: "json" });
      if (!player) return fail(404, "You're no longer in this game");
      const picks = Array.isArray(input.picks) ? input.picks.map((p) => cleanText(p, 60)).filter(Boolean) : [];
      const unique = [...new Set(picks.map((p) => p.toLowerCase()))];
      if (picks.length !== meta.keep || unique.length !== picks.length) return fail(400, `Pick exactly ${meta.keep} different cards`);
      player.picks = picks;
      await store.setJSON(key, player);
      return json({ ok: true, player });
    }

    case "unsubmit": {
      if (meta.status !== "lobby") return fail(409, "The game already started, so picks are locked");
      const key = `${code}/p/${cleanText(input.playerId, 64)}`;
      const player = await store.get(key, { type: "json" });
      if (!player) return fail(404, "You're no longer in this game");
      player.picks = null;
      await store.setJSON(key, player);
      return json({ ok: true, player });
    }

    case "start": {
      if (input.hostKey !== meta.hostKey) return fail(403, "Only the host device can start the game");
      meta.status = "started";
      await store.setJSON(`${code}/meta`, meta);
      const players = await listPlayers(store, code);
      return json({ ...publicRoom(meta), players: players.map((p) => ({ id: p.id, name: p.name, picks: p.picks })) });
    }

    case "close": {
      if (input.hostKey !== meta.hostKey) return fail(403, "Only the host device can close the game");
      // Anything written after this is removed when the code is reused.
      await store.setJSON(`${code}/meta`, { ...meta, status: "closed", closed: Date.now() });
      const old = await listAllBlobs(store, { prefix: `${code}/` });
      await Promise.all(old.filter((b) => b.key !== `${code}/meta`).map((b) => store.delete(b.key)));
      return json({ ok: true });
    }

    default:
      return fail(400, "Unknown action");
  }
}
