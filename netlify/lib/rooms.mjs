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

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const ROOM_TTL_MS = 1000 * 60 * 60 * 24; // rooms are ignored after a day

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
const fail = (status, error) => json({ error }, status);

const randomCode = () => Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join("");
const cleanCode = (c) => String(c || "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);
const cleanText = (s, max) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const clampInt = (v, lo, hi, dflt) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

async function getRoom(store, code) {
  if (code.length !== 4) return null;
  const meta = await store.get(`${code}/meta`, { type: "json" });
  if (!meta || Date.now() - meta.created > ROOM_TTL_MS) return null;
  return meta;
}

async function listPlayers(store, code) {
  const { blobs } = await store.list({ prefix: `${code}/p/` });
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
    for (let attempt = 0; attempt < 20; attempt++) {
      const newCode = randomCode();
      const meta = {
        code: newCode,
        hostKey: crypto.randomUUID(),
        dealt: clampInt(input.dealt, 1, 30, 10),
        keep: clampInt(input.keep, 1, 30, 5),
        seed: Math.floor(Math.random() * 2 ** 31),
        status: "lobby",
        created: Date.now(),
      };
      const existing = await store.get(`${newCode}/meta`, { type: "json" });
      if (existing && Date.now() - existing.created < ROOM_TTL_MS) continue;
      if (existing) {
        // Clear out an expired room that used the same code.
        const { blobs } = await store.list({ prefix: `${newCode}/` });
        await Promise.all(blobs.map((b) => store.delete(b.key)));
      }
      await store.setJSON(`${newCode}/meta`, meta);
      return json({ ...publicRoom(meta), hostKey: meta.hostKey });
    }
    return fail(503, "Couldn't find a free room code, try again");
  }

  const meta = await getRoom(store, code);
  if (!meta) return fail(404, "No game with that code");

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
      meta.status = "closed";
      await store.setJSON(`${code}/meta`, meta);
      return json({ ok: true });
    }

    default:
      return fail(400, "Unknown action");
  }
}
