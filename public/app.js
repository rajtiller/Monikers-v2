/* Monikers — pass-and-play party game.
 * One device is handed around: players draft secret cards, then teams take
 * timed turns giving clues across three rounds (describe, one word, charades).
 * Players can also join from their own phones to pick cards at the same time
 * (needs the /api/room function, so it works on the Netlify site, not from a file).
 * All state lives in localStorage so a refresh or locked phone loses nothing.
 */
(function () {
  "use strict";

  const STORAGE_KEY = "monikers-v2-state";
  const ROUNDS = [
    {
      name: "Describe it",
      short: "Describe",
      rule: "Say anything you want, except the words on the card (no spelling or rhyming tricks either). Your team can guess as many times as they like.",
    },
    {
      name: "One word",
      short: "One word",
      rule: "You may say exactly ONE word per card, as many times as you like. Your team can keep guessing. Gestures and sounds are not allowed.",
    },
    {
      name: "Charades",
      short: "Charades",
      rule: "No words at all, act it out! Sound effects are not allowed either. Same cards, so you remember them by now.",
    },
  ];
  const DEFAULT_SETTINGS = { dealt: 10, keep: 5, seconds: 60, skips: true };
  const MIN_CARRYOVER = 5; // seconds left over that carry into the next round
  const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // 24 letters, A-Z without I and O
  const CODE_LENGTH = 3;
  const CODE_UPPER = CODE_CHARS === CODE_CHARS.toUpperCase();
  const CODE_NUMERIC = /^[0-9]+$/.test(CODE_CHARS);
  const CODE_LABEL = CODE_NUMERIC ? "numbers" : "letters";
  const CODE_MISSING_LETTERS = CODE_UPPER && !CODE_NUMERIC
    ? [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].filter((ch) => !CODE_CHARS.includes(ch))
    : [];
  const CODE_VALID_RE = new RegExp(`^[${CODE_CHARS.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}]{${CODE_LENGTH}}$`);
  const normalizeCode = (c) => {
    const raw = String(c ?? "").replace(/\s+/g, "");
    return CODE_UPPER ? raw.toUpperCase() : raw;
  };
  const isValidCode = (c) => CODE_VALID_RE.test(c);
  const codeHint = () => {
    const detail = CODE_MISSING_LETTERS.length
      ? ` (no ${CODE_MISSING_LETTERS.length <= 2 ? CODE_MISSING_LETTERS.join(" or ") : CODE_MISSING_LETTERS.join(", ")})`
      : "";
    return `Room codes are ${CODE_LENGTH} ${CODE_LABEL}${detail}.`;
  };
  let joinError = "";

  // ---------- state ----------
  let state = load() || freshState();
  let tick = null;
  let wakeLock = null;

  function freshState(prev) {
    return {
      phase: "home",
      settings: prev ? prev.settings : { ...DEFAULT_SETTINGS },
      teams: prev
        ? prev.teams.map((t) => ({ name: t.name, players: [...t.players] }))
        : [
            { name: "Team 1", players: [] },
            { name: "Team 2", players: [] },
          ],
      draft: null,
      cards: [],
      round: 0,
      deck: [],
      results: {}, // cardId -> [teamIndex|null per round]
      scores: [],
      turnTeam: 0,
      nextPlayer: [],
      carryover: null, // {team, seconds}
      turn: null,
      online: null, // host side of a phone-join room: {code, hostKey, players, placed, removed, error}
    };
  }

  function save() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) { /* storage unavailable */ }
  }
  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  // ---------- helpers ----------
  const $app = document.getElementById("app");
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  // Deterministic shuffle, so every phone deals the same hands from a room's seed.
  const shuffleCache = new Map();
  function seededShuffle(arr, seed) {
    if (shuffleCache.has(seed)) return shuffleCache.get(seed);
    let a = seed >>> 0;
    const rnd = () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    shuffleCache.set(seed, out);
    return out;
  }
  function handFor(seed, index, size) {
    const bank = window.WORD_BANK;
    const out = [];
    for (let j = 0; j < size; j++) {
      const k = index * size + j;
      out.push(seededShuffle(bank, seed + Math.floor(k / bank.length))[k % bank.length]);
    }
    return out;
  }

  async function api(body) {
    let res;
    try {
      res = await fetch("/api/room", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    } catch (e) {
      throw new Error("Couldn't reach the game server. Check your connection.");
    }
    let data = {};
    try { data = await res.json(); } catch (e) { /* not JSON */ }
    if (!res.ok) {
      const err = new Error(data.error || "Phone joining isn't available here. Open the game from its website.");
      err.status = res.status;
      throw err;
    }
    return data;
  }
  let onlineAvailable = false;
  const joinUrl = (code) => {
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set("room", code);
    return url.toString();
  };

  const teamCls = (i) => `team-${i % 4}`;
  const teamName = (i) => esc(state.teams[i].name || `Team ${i + 1}`);
  const cardText = (id) => state.cards.find((c) => c.id === id).text;
  const totals = () => state.scores.map((r) => r.reduce((a, b) => a + b, 0));
  const fmtTime = (s) => {
    s = Math.max(0, Math.ceil(s));
    return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : String(s);
  };

  function setPhase(phase) {
    state.phase = phase;
    save();
    render();
    window.scrollTo(0, 0);
  }

  // ---------- sound / haptics / screen ----------
  let audioCtx = null;
  function beep(freq = 880, dur = 0.15, times = 1) {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      for (let i = 0; i < times; i++) {
        const o = audioCtx.createOscillator();
        const g = audioCtx.createGain();
        o.frequency.value = freq;
        o.connect(g); g.connect(audioCtx.destination);
        const t = audioCtx.currentTime + i * (dur + 0.08);
        g.gain.setValueAtTime(0.25, t);
        g.gain.exponentialRampToValueAtTime(0.001, t + dur);
        o.start(t); o.stop(t + dur);
      }
    } catch (e) { /* no audio */ }
  }
  const buzz = (p) => { if (navigator.vibrate) navigator.vibrate(p); };
  async function keepAwake(on) {
    try {
      if (on && "wakeLock" in navigator && !wakeLock) wakeLock = await navigator.wakeLock.request("screen");
      if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch (e) { /* not supported */ }
  }

  // ---------- rendering ----------
  function render(opts) {
    if (playerMode) return renderPlayer(opts);
    const views = {
      home: viewHome, setup: viewSetup, draftHandoff: viewDraftHandoff, draftPick: viewDraftPick,
      roundIntro: viewRoundIntro, handoff: viewHandoff, turn: viewTurn, summary: viewSummary,
      roundEnd: viewRoundEnd, gameOver: viewGameOver,
    };
    const kept = opts && opts.preserve ? captureInput() : null;
    $app.innerHTML = (views[state.phase] || viewHome)();
    if (state.phase === "turn") startTicking(); else stopTicking();
    if (state.phase === "setup" && state.online) { startLobbyPolling(); drawQr(); } else stopLobbyPolling();
    if (kept) restoreInput(kept);
    else {
      const focus = $app.querySelector("[autofocus]");
      if (focus && !("ontouchstart" in window)) focus.focus();
    }
  }

  // Background refreshes must not wipe what someone is typing.
  function captureInput() {
    const el = document.activeElement;
    if (!el || !el.id || !$app.contains(el) || el.tagName !== "INPUT" || el.type === "checkbox") return null;
    return { id: el.id, value: el.value, start: el.selectionStart, end: el.selectionEnd };
  }
  function restoreInput(k) {
    const el = document.getElementById(k.id);
    if (!el) return;
    el.value = k.value;
    el.focus();
    try { el.setSelectionRange(k.start, k.end); } catch (e) { /* number inputs */ }
  }

  function scoreBar() {
    const t = totals();
    return `<div class="scorebar">${state.teams.map((tm, i) =>
      `<div class="${teamCls(i)}"><div class="small team-name">${teamName(i)}</div><b>${t[i] || 0}</b></div>`).join("")}</div>`;
  }

  function viewHome() {
    const inProgress = state.cards.length > 0 || state.draft;
    return `
      <div class="hero">
        <div style="font-size:4rem">🎩</div>
        <h1>Monikers</h1>
        <p class="muted">Pass-and-play Fishbowl for one phone or computer.<br>Three rounds, same cards: describe it, one word, then charades.</p>
      </div>
      <div class="stack">
        ${inProgress ? `<button class="primary big" data-action="resume">Resume game</button>` : ""}
        <button class="${inProgress ? "" : "primary big"}" data-action="newGame">New game</button>
        ${onlineAvailable ? `
        <form class="row" data-join-code>
          <input type="text" id="join-code" placeholder="Room code" autocapitalize="characters" autocomplete="off" spellcheck="false" aria-label="Room code">
          <button type="submit" style="flex:0">Join on this phone</button>
        </form>
        ${joinError ? `<p class="small error center" role="alert">${esc(joinError)}</p>` : ""}` : ""}
        <button class="ghost" data-action="howTo">How to play</button>
      </div>
      <div id="howto" class="panel" hidden>
        <p><b>Draft.</b> Each player privately gets ${state.settings.dealt} cards and keeps ${state.settings.keep} (you can write your own too). Everyone's picks go into the bowl. Pick on your own phones by joining with the room code, or pass this device around.</p>
        ${ROUNDS.map((r, i) => `<p><b>Round ${i + 1}: ${r.name}.</b> ${r.rule}</p>`).join("")}
        <p><b>Turns.</b> Teams alternate. Hand the device to the clue-giver, who gets as many cards as possible before the timer runs out. A round ends when the bowl is empty; leftover time carries into the next round.</p>
        <p><b>Scoring.</b> 1 point per card guessed, every round. Highest total wins.</p>
      </div>`;
  }

  function remoteInfo(name) {
    const o = state.online;
    if (!o) return null;
    const id = Object.keys(o.placed).find((k) => o.placed[k] === name);
    if (!id) return null;
    const p = o.players.find((x) => x.id === id);
    return { id, ready: !!(p && p.ready) };
  }

  function viewOnlinePanel() {
    const o = state.online;
    if (!onlineAvailable && !o) return "";
    if (!o) {
      return `
        <div class="panel">
          <h3>📱 Pick cards on everyone's phones</h3>
          <p class="small muted">Open a room and everyone picks their cards at the same time on their own phone. The game itself still runs on this device.</p>
          <button data-action="openRoom">Open a room</button>
        </div>`;
    }
    const waiting = o.players.filter((p) => o.placed[p.id] && !p.ready).length;
    return `
      <div class="panel room-panel">
        <div class="room-head">
          <div>
            <p class="small muted">Join at <b>${esc(location.host + location.pathname)}</b> with code</p>
            <div class="room-code">${esc(o.code)}</div>
            <p class="small">${o.players.length} joined${o.players.length ? ` · ${o.players.length - waiting} ready` : ""}</p>
          </div>
          <div id="qr" class="qr" data-url="${esc(joinUrl(o.code))}"></div>
        </div>
        <div class="row">
          <button data-action="copyLink">Copy invite link</button>
          <button class="ghost" style="flex:0" data-action="closeRoom">Close room</button>
        </div>
        ${o.error ? `<p class="small error">${esc(o.error)}</p>` : ""}
        <p class="small muted">Players who join show up below with 📱. Tap a name to move them to another team. Anyone without a phone can be added here and picks on this device.</p>
      </div>`;
  }

  function viewSetup() {
    const s = state.settings;
    const o = state.online;
    const playerCount = state.teams.reduce((n, t) => n + t.players.length, 0);
    const notReady = o ? Object.values(o.placed).filter((n) => { const r = remoteInfo(n); return r && !r.ready; }) : [];
    const locals = state.teams.flatMap((t) => t.players).filter((n) => !remoteInfo(n));
    const ready = state.teams.every((t) => t.players.length >= 1) && playerCount >= 2 && s.keep >= 1 && s.dealt >= s.keep && !notReady.length;
    return `
      <div class="row"><h2>Set up</h2><button class="ghost" style="flex:0" data-action="home">✕</button></div>
      ${viewOnlinePanel()}
      ${state.teams.map((t, i) => `
        <div class="panel team-panel ${teamCls(i)}">
          <div class="row">
            <input type="text" class="team-name-input" id="team-name-${i}" data-team-name="${i}" value="${esc(t.name)}" maxlength="24" aria-label="Team name">
            ${state.teams.length > 2 ? `<button class="ghost" style="flex:0" data-action="removeTeam" data-i="${i}" aria-label="Remove team">🗑</button>` : ""}
          </div>
          <div class="chips">${t.players.map((p, j) => {
            const r = remoteInfo(p);
            const tag = r ? (r.ready ? ` <span title="Picked on their phone">📱✓</span>` : ` <span class="muted" title="Still picking">📱…</span>`) : "";
            return `<span class="chip"><button class="chip-name" data-action="movePlayer" data-i="${i}" data-j="${j}" title="Move to the next team">${esc(p)}${tag}</button><button data-action="removePlayer" data-i="${i}" data-j="${j}" aria-label="Remove ${esc(p)}">✕</button></span>`;
          }).join("") ||
            `<span class="muted small">No players yet</span>`}</div>
          <form class="row" data-add-player="${i}">
            <input type="text" id="add-p-${i}" placeholder="${o ? "Add a player without a phone" : "Add player name"}" maxlength="20" ${i === 0 && !o ? "autofocus" : ""}>
            <button type="submit" style="flex:0">Add</button>
          </form>
        </div>`).join("")}
      <div class="row">
        ${state.teams.length < 4 ? `<button data-action="addTeam">+ Team</button>` : ""}
        <button data-action="shuffleTeams" ${playerCount < 2 ? "disabled" : ""}>🔀 Shuffle teams</button>
      </div>
      <div class="panel">
        <h3>Settings</h3>
        <label class="field">Cards dealt to each player <input type="number" min="1" max="30" data-setting="dealt" value="${s.dealt}" ${o ? "disabled" : ""}></label>
        <label class="field">Cards each player keeps <input type="number" min="1" max="30" data-setting="keep" value="${s.keep}" ${o ? "disabled" : ""}></label>
        ${o ? `<p class="small muted">Card counts are locked while a room is open.</p>` : ""}
        <label class="field">Seconds per turn <input type="number" min="10" max="300" step="5" data-setting="seconds" value="${s.seconds}"></label>
        <label class="field">Allow skipping cards <input type="checkbox" data-setting="skips" ${s.skips ? "checked" : ""} style="width:24px;height:24px"></label>
        <p class="small muted">${playerCount} players × ${s.keep} cards = <b>${playerCount * s.keep}</b> cards in the bowl.</p>
      </div>
      <button class="primary big" data-action="startDraft" ${ready ? "" : "disabled"}>${o && !locals.length ? "Start game →" : o ? `Start · ${locals.length} still pick here →` : "Start card draft →"}</button>
      ${notReady.length ? `<p class="small muted center">Waiting for ${notReady.map(esc).join(", ")} to finish picking.</p>`
        : ready ? "" : `<p class="small muted center">Every team needs at least one player, and players must keep no more cards than they are dealt.</p>`}`;
  }

  function viewDraftHandoff() {
    const d = state.draft;
    const who = d.order[d.idx];
    return `
      <div class="hero ${teamCls(who.team)}">
        <span class="badge">Card draft · ${d.idx + 1} of ${d.order.length}</span>
        <p class="muted">Pass the device to</p>
        <h1 class="team-name">${esc(who.player)}</h1>
        <p class="muted">Pick your cards in secret. Don't let anyone see!</p>
      </div>
      <button class="primary big" data-action="showDraft">I'm ${esc(who.player)}, show my cards</button>
      ${d.idx > 0 ? `<button class="ghost" data-action="draftBack">← Back to previous player</button>` : `<button class="ghost" data-action="toSetup">← Back to setup</button>`}`;
  }

  function viewDraftPick() {
    const d = state.draft;
    const who = d.order[d.idx];
    const keep = state.settings.keep;
    const n = d.selected.length;
    return `
      <div class="row"><div><span class="badge">${esc(who.player)}</span></div><div class="center"><b>${n}</b> / ${keep} picked</div></div>
      <p class="muted small">Tap ${keep} card${keep > 1 ? "s" : ""} to put in the bowl. Pick things most people will know.</p>
      <div class="pick-list">
        ${d.dealt.map((text, i) => {
          const on = d.selected.includes(i);
          return `<button class="pick ${on ? "on" : ""}" data-action="togglePick" data-i="${i}" ${!on && n >= keep ? "disabled" : ""}>
            <span>${esc(text)}</span><span class="mark">${on ? "✓" : ""}</span></button>`;
        }).join("")}
      </div>
      <form class="row" data-add-custom>
        <input type="text" placeholder="Or write your own card…" maxlength="60" ${n >= keep ? "disabled" : ""}>
        <button type="submit" style="flex:0" ${n >= keep ? "disabled" : ""}>Add</button>
      </form>
      <button class="primary big" data-action="finishPick" ${n === keep ? "" : "disabled"}>Done, hide my cards</button>`;
  }

  function viewRoundIntro() {
    const r = ROUNDS[state.round];
    return `
      ${scoreBar()}
      <div class="hero">
        <span class="badge">Round ${state.round + 1} of 3</span>
        <h1>${r.name}</h1>
        <div class="rule"><p>${r.rule}</p></div>
        <p class="muted">${state.cards.length} cards in the bowl · 1 point each</p>
      </div>
      <button class="primary big" data-action="toHandoff">Let's go →</button>`;
  }

  function currentClueGiver() {
    const t = state.turnTeam;
    const players = state.teams[t].players;
    return players[state.nextPlayer[t] % players.length];
  }

  function turnSeconds(team) {
    return state.carryover && state.carryover.team === team ? state.carryover.seconds : state.settings.seconds;
  }

  function viewHandoff() {
    const t = state.turnTeam;
    const r = ROUNDS[state.round];
    const secs = turnSeconds(t);
    const carry = state.carryover && state.carryover.team === t;
    return `
      ${scoreBar()}
      <div class="hero ${teamCls(t)}">
        <span class="badge">Round ${state.round + 1}: ${r.short} · ${state.deck.length} card${state.deck.length === 1 ? "" : "s"} left</span>
        <span class="badge team">${teamName(t)}</span>
        <p class="muted">Pass the device to the clue-giver</p>
        <h1 class="team-name">${esc(currentClueGiver())}</h1>
        <div class="rule small"><p>${r.rule}</p></div>
        ${carry ? `<p><b>${fmtTime(secs)}s</b> of leftover time from last round!</p>` : ""}
      </div>
      <button class="primary big" data-action="startTurn">Start ${fmtTime(secs)}s timer</button>
      <div class="row">
        <button class="ghost" data-action="skipClueGiver">Different clue-giver</button>
        <button class="ghost" data-action="menu">Menu</button>
      </div>`;
  }

  function timeLeft() {
    const tr = state.turn;
    if (!tr) return 0;
    return tr.paused ? tr.remaining : Math.max(0, (tr.endsAt - Date.now()) / 1000);
  }

  function viewTurn() {
    const tr = state.turn;
    const left = timeLeft();
    const pct = Math.max(0, Math.min(100, (left / tr.total) * 100));
    const canSkip = state.settings.skips && state.deck.length > 0;
    return `
      <div class="${teamCls(tr.team)} stack grow">
        <div class="turn-top">
          <span class="badge team">${teamName(tr.team)} · ${tr.got.length} got</span>
          <span id="timer" class="timer ${left <= 10 ? "low" : ""}">${fmtTime(left)}</span>
        </div>
        <div class="timebar"><div id="timebar" style="width:${pct}%"></div></div>
        <div id="card" class="card ${tr.paused ? "paused" : ""}" data-action="${tr.paused ? "pause" : ""}">${tr.paused ? "Paused" : esc(cardText(tr.current))}</div>
        <p class="small muted center">Round ${state.round + 1}: ${ROUNDS[state.round].short} · ${state.deck.length} more in the bowl</p>
        <div class="turn-buttons">
          <button class="bad big" data-action="skipCard" ${canSkip && !tr.paused ? "" : "disabled"}>Skip</button>
          <button class="good big" data-action="gotIt" ${tr.paused ? "disabled" : ""}>Got it! ✓</button>
        </div>
        <div class="row">
          <button class="ghost" data-action="pause">${tr.paused ? "▶ Resume" : "⏸ Pause"}</button>
          <button class="ghost" data-action="endTurnEarly">End turn</button>
        </div>
      </div>`;
  }

  function viewSummary() {
    const tr = state.turn;
    const kept = tr.got.filter((g) => !tr.undone.includes(g));
    return `
      <div class="${teamCls(tr.team)} stack grow">
        <h2>${tr.reason === "empty" ? "Bowl empty!" : "Time's up!"}</h2>
        <p><span class="team-name">${teamName(tr.team)}</span> got <b>${kept.length}</b> card${kept.length === 1 ? "" : "s"} with ${esc(tr.player)} giving clues.</p>
        ${tr.got.length ? `<p class="small muted">Tap a card to un-count it if it was pressed by mistake or broke the rules. It goes back in the bowl.</p>` : ""}
        <div class="result-list">
          ${tr.got.map((id) => `<button class="result-item ${tr.undone.includes(id) ? "off" : ""}" data-action="toggleUndo" data-id="${id}">
              <span>${esc(cardText(id))}</span><span>${tr.undone.includes(id) ? "↺" : "✓"}</span></button>`).join("") ||
            `<p class="muted">No cards this turn.</p>`}
        </div>
        <div class="spacer"></div>
        <button class="primary big" data-action="confirmTurn">Confirm</button>
      </div>`;
  }

  function scoreTable(upToRound) {
    const t = totals();
    return `<table>
      <thead><tr><th>Team</th>${ROUNDS.slice(0, upToRound + 1).map((r, i) => `<th>R${i + 1}</th>`).join("")}<th>Total</th></tr></thead>
      <tbody>${state.teams.map((tm, i) => `<tr class="${teamCls(i)}"><td><span class="dot"></span>${teamName(i)}</td>
        ${ROUNDS.slice(0, upToRound + 1).map((r, k) => `<td>${state.scores[i][k]}</td>`).join("")}<td><b>${t[i]}</b></td></tr>`).join("")}
      </tbody></table>`;
  }

  function cardBreakdown() {
    return `<div class="result-list">${state.cards.map((c) => `
      <div class="result-item"><span>${esc(c.text)} <span class="small muted">· ${esc(c.author)}</span></span>
        <span class="marks">${ROUNDS.map((r, k) => {
          const team = (state.results[c.id] || [])[k];
          return team == null ? `<span class="mark-cell" title="Round ${k + 1}: not guessed">·</span>`
            : `<span class="mark-cell got ${teamCls(team)}" title="Round ${k + 1}: ${teamName(team)}">${k + 1}</span>`;
        }).join("")}</span></div>`).join("")}</div>`;
  }

  function viewRoundEnd() {
    const leaders = leadersText();
    return `
      <div class="hero">
        <span class="badge">Round ${state.round + 1} complete</span>
        <h1>${ROUNDS[state.round].name}: done!</h1>
        <div class="panel" style="width:100%">${scoreTable(state.round)}</div>
        <p>${leaders}</p>
        ${state.carryover ? `<p class="muted small">${teamName(state.carryover.team)} starts next round with ${fmtTime(state.carryover.seconds)}s left over.</p>` : ""}
      </div>
      <button class="primary big" data-action="nextRound">On to round ${state.round + 2}: ${ROUNDS[state.round + 1].name} →</button>
      <button class="ghost" data-action="toggleBreakdown">Show which cards each team got</button>
      <div id="breakdown" hidden>${cardBreakdown()}</div>`;
  }

  function leadersText() {
    const t = totals();
    const best = Math.max(...t);
    const top = t.map((v, i) => (v === best ? i : -1)).filter((i) => i >= 0);
    if (top.length > 1) return "It's tied!";
    return `<span class="${teamCls(top[0])}"><span class="team-name">${teamName(top[0])}</span></span> is in the lead.`;
  }

  function viewGameOver() {
    const t = totals();
    const best = Math.max(...t);
    const top = t.map((v, i) => (v === best ? i : -1)).filter((i) => i >= 0);
    return `
      <div class="hero">
        <div style="font-size:3.5rem">🏆</div>
        ${top.length > 1
          ? `<div class="winner">It's a tie!</div>`
          : `<div class="winner ${teamCls(top[0])}">${teamName(top[0])} wins!</div>`}
        <div class="panel" style="width:100%">${scoreTable(2)}</div>
      </div>
      <h3>Every card</h3>
      <p class="small muted">Numbered squares show which round each card was guessed and by which team's colour.</p>
      ${cardBreakdown()}
      <button class="primary big" data-action="rematch">Play again (same teams, new cards)</button>
      <button data-action="newGame">New game</button>`;
  }

  // ---------- timer ----------
  function startTicking() {
    stopTicking();
    tick = setInterval(onTick, 200);
  }
  function stopTicking() { if (tick) { clearInterval(tick); tick = null; } }
  function onTick() {
    const tr = state.turn;
    if (!tr || tr.paused) return;
    const left = timeLeft();
    const el = document.getElementById("timer");
    const bar = document.getElementById("timebar");
    if (el) { el.textContent = fmtTime(left); el.classList.toggle("low", left <= 10); }
    if (bar) bar.style.width = `${(left / tr.total) * 100}%`;
    const whole = Math.ceil(left);
    if (whole <= 5 && whole > 0 && whole !== tr.lastBeep) { tr.lastBeep = whole; beep(660, 0.08); }
    if (left <= 0) endTurn("time");
  }

  // ---------- game logic ----------
  // remote: picks already made on phones, [{player, team, cards}]; those players skip the pass-around draft.
  function startDraft(remote = []) {
    const skip = new Set(remote.map((r) => r.player));
    // Interleave teams so the device moves around the room.
    const order = [];
    const maxLen = Math.max(...state.teams.map((t) => t.players.length));
    for (let j = 0; j < maxLen; j++) state.teams.forEach((t, i) => { if (t.players[j] && !skip.has(t.players[j])) order.push({ team: i, player: t.players[j] }); });
    const taken = new Set(remote.flatMap((r) => r.cards));
    state.draft = { order, idx: 0, pool: shuffle(window.WORD_BANK.filter((w) => !taken.has(w))), dealt: [], selected: [], picks: [], remote };
    state.cards = [];
    if (!order.length) return startGame();
    setPhase("draftHandoff");
  }

  async function startFromSetup(btn) {
    const o = state.online;
    if (!o) return startDraft();
    btn.disabled = true;
    btn.textContent = "Collecting cards…";
    let data;
    try {
      data = await api({ action: "start", code: o.code, hostKey: o.hostKey });
    } catch (e) {
      o.error = e.message;
      save(); render();
      return;
    }
    const remote = [];
    for (const [id, name] of Object.entries(o.placed)) {
      const p = data.players.find((x) => x.id === id);
      const team = state.teams.findIndex((t) => t.players.includes(name));
      if (p && Array.isArray(p.picks) && team >= 0) remote.push({ player: name, team, cards: p.picks });
    }
    state.online = null;
    startDraft(remote);
  }

  function dealFor(d) {
    if (d.dealt.length) return; // keep the same hand if they come back to it
    const n = state.settings.dealt;
    if (d.pool.length < n) d.pool = d.pool.concat(shuffle(window.WORD_BANK.filter((w) => !usedTexts().has(w))));
    d.dealt = d.pool.splice(0, n);
    d.selected = [];
  }
  function usedTexts() {
    const set = new Set();
    state.draft.picks.forEach((p) => p.cards.forEach((c) => set.add(c)));
    return set;
  }

  function finishPick() {
    const d = state.draft;
    const who = d.order[d.idx];
    const chosen = d.selected.map((i) => d.dealt[i]);
    // Unused cards go to the bottom of the pool so they can be dealt to someone else.
    d.pool = d.pool.concat(d.dealt.filter((_, i) => !d.selected.includes(i)).filter((w) => window.WORD_BANK.includes(w)));
    d.picks[d.idx] = { player: who.player, team: who.team, cards: chosen, hand: d.dealt };
    d.dealt = []; d.selected = [];
    d.idx++;
    if (d.idx >= d.order.length) return startGame();
    setPhase("draftHandoff");
  }

  function draftBack() {
    const d = state.draft;
    d.idx--;
    const prev = d.picks[d.idx];
    d.picks.length = d.idx;
    d.dealt = prev.hand;
    d.selected = prev.cards.map((c) => prev.hand.indexOf(c));
    setPhase("draftHandoff");
  }

  function startGame() {
    const seen = new Set();
    let id = 0;
    state.cards = [];
    (state.draft.remote || []).concat(state.draft.picks).forEach((p) => p.cards.forEach((text) => {
      const key = text.trim().toLowerCase();
      if (seen.has(key)) return; // two players picked the same card
      seen.add(key);
      state.cards.push({ id: id++, text: text.trim(), author: p.player });
    }));
    state.draft = null;
    state.round = 0;
    state.results = {};
    state.cards.forEach((c) => (state.results[c.id] = [null, null, null]));
    state.scores = state.teams.map(() => [0, 0, 0]);
    state.turnTeam = Math.floor(Math.random() * state.teams.length);
    state.nextPlayer = state.teams.map(() => 0);
    state.carryover = null;
    state.deck = shuffle(state.cards.map((c) => c.id));
    setPhase("roundIntro");
  }

  function startTurn() {
    const team = state.turnTeam;
    const secs = turnSeconds(team);
    state.carryover = null;
    state.turn = {
      team, player: currentClueGiver(), total: secs, endsAt: Date.now() + secs * 1000,
      paused: false, remaining: secs, current: state.deck.shift(), got: [], undone: [], lastBeep: null, reason: null,
    };
    beep(990, 0.12);
    keepAwake(true);
    setPhase("turn");
  }

  function gotIt() {
    const tr = state.turn;
    tr.got.push(tr.current);
    buzz(30);
    if (!state.deck.length) {
      tr.current = null;
      return endTurn("empty");
    }
    tr.current = state.deck.shift();
    save();
    render();
    const card = document.getElementById("card");
    if (card) card.classList.add("flash-good");
  }

  function skipCard() {
    const tr = state.turn;
    if (!state.deck.length) return;
    // Put the skipped card somewhere in the back half so it doesn't come straight back.
    const pos = Math.floor(state.deck.length / 2) + Math.floor(Math.random() * (Math.ceil(state.deck.length / 2) + 1));
    state.deck.splice(pos, 0, tr.current);
    tr.current = state.deck.shift();
    save();
    render();
  }

  function togglePause() {
    const tr = state.turn;
    if (tr.paused) { tr.paused = false; tr.endsAt = Date.now() + tr.remaining * 1000; }
    else { tr.remaining = timeLeft(); tr.paused = true; }
    save();
    render();
  }

  function endTurn(reason) {
    const tr = state.turn;
    if (!tr || state.phase !== "turn") return;
    tr.remaining = timeLeft();
    tr.reason = reason;
    if (tr.current != null) {
      // Card in hand goes back into the bowl at a random spot.
      state.deck.splice(Math.floor(Math.random() * (state.deck.length + 1)), 0, tr.current);
      tr.current = null;
    }
    if (reason === "time") { beep(440, 0.35, 2); buzz([200, 100, 200]); }
    if (reason === "empty") { beep(1200, 0.12, 3); buzz([80, 60, 80]); }
    keepAwake(false);
    setPhase("summary");
  }

  function confirmTurn() {
    const tr = state.turn;
    const kept = tr.got.filter((g) => !tr.undone.includes(g));
    kept.forEach((id) => (state.results[id][state.round] = tr.team));
    state.scores[tr.team][state.round] += kept.length;
    // Un-counted cards go back in the bowl.
    tr.undone.forEach((id) => state.deck.splice(Math.floor(Math.random() * (state.deck.length + 1)), 0, id));
    state.nextPlayer[tr.team]++;
    const roundOver = state.deck.length === 0;
    if (roundOver && tr.reason === "empty" && tr.remaining >= MIN_CARRYOVER && state.round < 2) {
      state.carryover = { team: tr.team, seconds: Math.round(tr.remaining) };
    } else {
      state.carryover = null;
    }
    state.turn = null;
    state.turnTeam = (tr.team + 1) % state.teams.length;
    if (roundOver) {
      if (state.carryover) state.turnTeam = state.carryover.team; // they keep going with leftover time
      setPhase(state.round >= 2 ? "gameOver" : "roundEnd");
    } else {
      setPhase("handoff");
    }
  }

  function nextRound() {
    state.round++;
    state.deck = shuffle(state.cards.map((c) => c.id));
    setPhase("roundIntro");
  }

  // ---------- host lobby (players joining from phones) ----------
  let lobbyTimer = null;
  let lastLobby = "";
  function startLobbyPolling() {
    if (lobbyTimer) return;
    pollLobby();
    lobbyTimer = setInterval(pollLobby, 2500);
  }
  function stopLobbyPolling() { if (lobbyTimer) { clearInterval(lobbyTimer); lobbyTimer = null; lastLobby = ""; } }
  async function pollLobby() {
    const o = state.online;
    if (!o || state.phase !== "setup") return stopLobbyPolling();
    let data;
    try {
      data = await api({ action: "lobby", code: o.code });
    } catch (e) {
      if (!state.online) return;
      const msg = e.status === 404 ? "This room has expired. Close it and open a new one." : e.message;
      if (o.error !== msg) { o.error = msg; save(); render({ preserve: true }); }
      return;
    }
    if (!state.online || state.online.code !== data.code) return;
    const snapshot = JSON.stringify(data.players);
    if (snapshot === lastLobby && !o.error) return;
    lastLobby = snapshot;
    o.error = null;
    syncLobby(data.players);
    save();
    render({ preserve: true });
  }
  function syncLobby(players) {
    const o = state.online;
    o.players = players;
    const allNames = () => state.teams.flatMap((t) => t.players.map((n) => n.toLowerCase()));
    const placedNames = () => Object.values(o.placed).map((n) => n.toLowerCase());
    for (const p of players) {
      if (o.removed.includes(p.id) || o.placed[p.id]) continue;
      const lower = p.name.toLowerCase();
      const localTeam = state.teams.find((t) => t.players.some((n) => n.toLowerCase() === lower));
      if (localTeam && !placedNames().includes(lower)) {
        // Someone already added by name on this device has joined from their phone.
        o.placed[p.id] = localTeam.players.find((n) => n.toLowerCase() === lower);
        continue;
      }
      let name = p.name;
      for (let k = 2; allNames().includes(name.toLowerCase()); k++) name = `${p.name} (${k})`;
      const smallest = state.teams.reduce((best, t, i) => (t.players.length < state.teams[best].players.length ? i : best), 0);
      state.teams[smallest].players.push(name);
      o.placed[p.id] = name;
    }
  }
  let qrLoading = null;
  function drawQr() {
    if (!document.getElementById("qr")) return;
    const paint = () => {
      const el = document.getElementById("qr");
      if (!el || !window.qrcode || el.dataset.drawn === el.dataset.url) return;
      const qr = window.qrcode(0, "M");
      qr.addData(el.dataset.url);
      qr.make();
      el.innerHTML = qr.createSvgTag(4, 0);
      el.dataset.drawn = el.dataset.url;
    };
    if (window.qrcode) return paint();
    if (!qrLoading) {
      qrLoading = new Promise((resolve) => {
        const s = document.createElement("script");
        s.src = "vendor/qrcode.js"; // qrcode-generator 1.4.4, MIT licence
        s.onload = resolve;
        s.onerror = resolve; // no QR code, the room code still works
        document.head.appendChild(s);
      });
    }
    qrLoading.then(paint);
  }

  // ---------- player phone (joined with ?room=CODE) ----------
  const PLAYER_KEY = "monikers-v2-player";
  const roomParam = new URLSearchParams(location.search).get("room");
  const playerMode = roomParam != null && roomParam.trim() !== "" ? normalizeCode(roomParam) : null;
  let me = null; // {code, playerId, name, room, hand, selected, view, error, busy, invalidCode}
  let playerTimer = null;

  function saveMe() { try { localStorage.setItem(PLAYER_KEY, JSON.stringify(me)); } catch (e) { /* ignore */ } }
  function loadMe() { try { return JSON.parse(localStorage.getItem(PLAYER_KEY)); } catch (e) { return null; } }

  function setMe(view) { me.view = view; me.error = null; saveMe(); render(); window.scrollTo(0, 0); }

  async function bootPlayer() {
    const stored = loadMe();
    me = { code: playerMode, playerId: null, name: "", room: null, hand: [], selected: [], view: "loading", error: null, invalidCode: false };
    if (!isValidCode(playerMode)) {
      me.invalidCode = true;
      me.view = "join";
      me.error = `"${playerMode}" isn't a valid room code. ${codeHint()}`;
      return render();
    }
    render();
    if (stored && stored.code === playerMode && stored.playerId) {
      try {
        const data = await api({ action: "me", code: playerMode, playerId: stored.playerId });
        me = { ...stored, room: data.room, error: null, invalidCode: false };
        if (!me.hand || !me.hand.length) me.hand = handFor(data.room.seed, data.player.hand, data.room.dealt);
        if (Array.isArray(data.player.picks)) me.selected = data.player.picks.map((p) => me.hand.indexOf(p)).filter((i) => i >= 0);
        return setMe(data.room.status !== "lobby" ? "started" : Array.isArray(data.player.picks) ? "waiting" : "pick");
      } catch (e) {
        if (e.status !== 404) { me.view = "join"; me.error = e.message; return render(); }
      }
    }
    try {
      const data = await api({ action: "lobby", code: playerMode });
      if (data.status !== "lobby") { me.view = "join"; me.error = "This game has already started."; return render(); }
      setMe("join");
    } catch (e) {
      me.view = "join";
      me.error = e.status === 404 ? `No game found with code ${playerMode}. It may be wrong or expired — check with the host.` : e.message;
      render();
    }
  }

  function renderPlayer(opts) {
    const kept = opts && opts.preserve ? captureInput() : null;
    const views = { loading: pvLoading, join: pvJoin, pick: pvPick, waiting: pvWaiting, started: pvStarted };
    $app.innerHTML = (views[me.view] || pvLoading)();
    if (me.view === "waiting" || me.view === "pick") startPlayerPolling(); else stopPlayerPolling();
    if (kept) restoreInput(kept);
  }
  const pvError = () => (me.error ? `<p class="error center">${esc(me.error)}</p>` : "");
  const pvLoading = () => `<div class="hero"><div style="font-size:3rem">🎩</div><p class="muted">Finding game ${esc(me.code)}…</p></div>`;
  function pvJoin() {
    return `
      <div class="hero">
        <div style="font-size:3.5rem">🎩</div>
        <span class="badge">Monikers · room ${esc(me.code)}</span>
        <h1>Join the game</h1>
        <p class="muted">You'll pick your cards in secret on this phone. The game itself happens on the host's device.</p>
      </div>
      ${pvError()}
      ${me.invalidCode ? "" : `
      <form class="stack" data-player-join>
        <input type="text" id="p-name" placeholder="Your name" maxlength="20" autocomplete="given-name" value="${esc(me.name || "")}" autofocus>
        <button type="submit" class="primary big" ${me.busy ? "disabled" : ""}>${me.busy ? "Joining…" : "Join"}</button>
      </form>`}
      <a class="ghost center small" href="${esc(location.pathname)}">${me.invalidCode ? "Go to Monikers" : "Not playing? Go to Monikers"}</a>`;
  }
  function pvPick() {
    const keep = me.room.keep;
    const n = me.selected.length;
    return `
      <div class="row"><div><span class="badge">${esc(me.name)} · room ${esc(me.code)}</span></div><div class="center"><b>${n}</b> / ${keep} picked</div></div>
      <p class="muted small">Tap ${keep} card${keep > 1 ? "s" : ""} to put in the bowl. Keep them secret!</p>
      <div class="pick-list">
        ${me.hand.map((text, i) => {
          const on = me.selected.includes(i);
          return `<button class="pick ${on ? "on" : ""}" data-action="pTogglePick" data-i="${i}" ${!on && n >= keep ? "disabled" : ""}>
            <span>${esc(text)}</span><span class="mark">${on ? "✓" : ""}</span></button>`;
        }).join("")}
      </div>
      <form class="row" data-player-custom>
        <input type="text" id="p-custom" placeholder="Or write your own card…" maxlength="60" ${n >= keep ? "disabled" : ""}>
        <button type="submit" style="flex:0" ${n >= keep ? "disabled" : ""}>Add</button>
      </form>
      ${pvError()}
      <button class="primary big" data-action="pSubmit" ${n === keep && !me.busy ? "" : "disabled"}>${me.busy ? "Sending…" : "Put my cards in the bowl"}</button>`;
  }
  function pvWaiting() {
    return `
      <div class="hero">
        <div style="font-size:3.5rem">✅</div>
        <h1>You're in, ${esc(me.name)}!</h1>
        <p class="muted">Your cards are in the bowl. Waiting for the host to start the game.</p>
        <div class="panel" style="width:100%">
          <p class="small muted">Your cards (keep them secret):</p>
          ${me.selected.map((i) => `<p><b>${esc(me.hand[i])}</b></p>`).join("")}
        </div>
      </div>
      ${pvError()}
      <button data-action="pChange" ${me.busy ? "disabled" : ""}>Change my cards</button>`;
  }
  function pvStarted() {
    return `
      <div class="hero">
        <div style="font-size:3.5rem">🎉</div>
        <h1>The game is on!</h1>
        <p class="muted">Put your phone down and gather round the host's device. It gets passed to whoever is giving clues.</p>
      </div>
      <a class="ghost center small" href="${esc(location.pathname)}">Open Monikers on this phone</a>`;
  }

  function startPlayerPolling() {
    if (playerTimer) return;
    playerTimer = setInterval(async () => {
      try {
        const data = await api({ action: "lobby", code: me.code });
        if (data.status !== "lobby") {
          if (me.view === "pick") me.error = null;
          setMe("started");
        } else if (!data.players.some((p) => p.id === me.playerId)) {
          me.playerId = null;
          me.view = "join";
          me.error = "The host removed you from the game. You can join again.";
          saveMe(); render();
        }
      } catch (e) {
        if (e.status !== 404 || !me.playerId) return; // connection trouble: keep trying quietly
        // The host closed the room (or it expired), and its code may soon belong to another room.
        stopPlayerPolling();
        me.playerId = null;
        me.invalidCode = true;
        me.view = "join";
        me.error = "This room was closed. Ask the host for a new code.";
        saveMe(); render();
      }
    }, 3000);
  }
  function stopPlayerPolling() { if (playerTimer) { clearInterval(playerTimer); playerTimer = null; } }

  async function playerJoin(name) {
    me.name = name;
    me.busy = true; me.error = null; render();
    try {
      const data = await api({ action: "join", code: me.code, name });
      me.busy = false;
      me.playerId = data.player.id;
      me.name = data.player.name;
      me.room = data.room;
      me.hand = handFor(data.room.seed, data.player.hand, data.room.dealt);
      me.selected = [];
      setMe("pick");
    } catch (e) {
      me.busy = false; me.error = e.message; saveMe(); render();
    }
  }

  const playerActions = {
    pTogglePick: (el) => {
      const i = +el.dataset.i;
      const k = me.selected.indexOf(i);
      if (k >= 0) me.selected.splice(k, 1);
      else if (me.selected.length < me.room.keep) me.selected.push(i);
      saveMe(); render({ preserve: true });
    },
    pSubmit: async () => {
      me.busy = true; me.error = null; render();
      try {
        await api({ action: "submit", code: me.code, playerId: me.playerId, picks: me.selected.map((i) => me.hand[i]) });
        me.busy = false;
        setMe("waiting");
      } catch (e) {
        me.busy = false; me.error = e.message;
        if (e.status === 409) return setMe("started");
        saveMe(); render();
      }
    },
    pChange: async () => {
      me.busy = true; render();
      try {
        await api({ action: "unsubmit", code: me.code, playerId: me.playerId });
        me.busy = false;
        setMe("pick");
      } catch (e) {
        me.busy = false; me.error = e.message;
        if (e.status === 409) return setMe("started");
        saveMe(); render();
      }
    },
  };

  // ---------- events ----------
  // Two-tap confirmation (browser confirm() dialogs are blocked in some embeds).
  function armed(el, label) {
    if (el.dataset.armed) return true;
    const orig = el.textContent;
    el.dataset.armed = "1";
    el.textContent = label;
    setTimeout(() => { if (el.isConnected) { delete el.dataset.armed; el.textContent = orig; } }, 3000);
    return false;
  }

  const actions = {
    home: () => { joinError = ""; setPhase("home"); },
    menu: () => setPhase("home"),
    resume: () => {
      if (state.phase === "home") {
        // figure out where we were
        if (state.draft) return setPhase("draftHandoff");
        if (state.turn) return setPhase(state.turn.reason ? "summary" : "turn");
        return setPhase(state.deck.length ? "handoff" : state.round >= 2 ? "gameOver" : "roundEnd");
      }
    },
    newGame: (el) => {
      if ((state.cards.length || state.draft) && !armed(el, "Tap again: current game will be lost")) return;
      joinError = "";
      state = freshState(state);
      setPhase("setup");
    },
    rematch: () => { state = freshState(state); setPhase("setup"); },
    howTo: () => { const h = document.getElementById("howto"); h.hidden = !h.hidden; },
    toSetup: () => { state.draft = null; setPhase("setup"); },
    addTeam: () => { state.teams.push({ name: `Team ${state.teams.length + 1}`, players: [] }); save(); render(); },
    removeTeam: (el) => {
      const i = +el.dataset.i;
      const moved = state.teams[i].players;
      state.teams.splice(i, 1);
      state.teams[0].players.push(...moved);
      save(); render();
    },
    removePlayer: (el) => {
      const [name] = state.teams[+el.dataset.i].players.splice(+el.dataset.j, 1);
      const r = remoteInfo(name);
      if (r) { state.online.removed.push(r.id); delete state.online.placed[r.id]; }
      save(); render();
    },
    movePlayer: (el) => {
      const i = +el.dataset.i;
      const [name] = state.teams[i].players.splice(+el.dataset.j, 1);
      state.teams[(i + 1) % state.teams.length].players.push(name);
      save(); render();
    },
    openRoom: async (el) => {
      el.disabled = true;
      el.textContent = "Opening…";
      try {
        const room = await api({ action: "create", dealt: state.settings.dealt, keep: state.settings.keep });
        state.online = { code: room.code, hostKey: room.hostKey, players: [], placed: {}, removed: [], error: null };
        save(); render();
      } catch (e) {
        el.disabled = false;
        el.textContent = "Open a room";
        el.insertAdjacentHTML("afterend", `<p class="small error">${esc(e.message)}</p>`);
      }
    },
    closeRoom: (el) => {
      if (!armed(el, "Tap again to close")) return;
      const o = state.online;
      api({ action: "close", code: o.code, hostKey: o.hostKey }).catch(() => {});
      state.online = null; // anyone who joined stays on their team and picks on this device
      save(); render();
    },
    copyLink: async (el) => {
      try { await navigator.clipboard.writeText(joinUrl(state.online.code)); el.textContent = "Copied!"; }
      catch (e) { el.textContent = joinUrl(state.online.code); }
      setTimeout(() => { if (el.isConnected) el.textContent = "Copy invite link"; }, 2500);
    },
    shuffleTeams: () => {
      const all = shuffle(state.teams.flatMap((t) => t.players));
      state.teams.forEach((t) => (t.players = []));
      all.forEach((p, k) => state.teams[k % state.teams.length].players.push(p));
      save(); render();
    },
    startDraft: (el) => startFromSetup(el),
    showDraft: () => { dealFor(state.draft); setPhase("draftPick"); },
    draftBack: () => draftBack(),
    togglePick: (el) => {
      const d = state.draft; const i = +el.dataset.i;
      const k = d.selected.indexOf(i);
      if (k >= 0) d.selected.splice(k, 1);
      else if (d.selected.length < state.settings.keep) d.selected.push(i);
      save(); render();
    },
    finishPick: () => finishPick(),
    toHandoff: () => setPhase("handoff"),
    skipClueGiver: () => {
      const t = state.turnTeam;
      if (state.teams[t].players.length > 1) { state.nextPlayer[t]++; save(); render(); }
    },
    startTurn: () => startTurn(),
    gotIt: () => gotIt(),
    skipCard: () => skipCard(),
    pause: () => togglePause(),
    endTurnEarly: (el) => { if (armed(el, "Tap again to end turn")) endTurn("time"); },
    toggleUndo: (el) => {
      const tr = state.turn; const id = +el.dataset.id;
      const k = tr.undone.indexOf(id);
      if (k >= 0) tr.undone.splice(k, 1); else tr.undone.push(id);
      save(); render();
    },
    confirmTurn: () => confirmTurn(),
    nextRound: () => nextRound(),
    toggleBreakdown: () => { const b = document.getElementById("breakdown"); b.hidden = !b.hidden; },
  };

  $app.addEventListener("click", (e) => {
    const el = e.target.closest("[data-action]");
    if (!el || el.disabled || !el.dataset.action) return;
    e.preventDefault();
    const fn = (playerMode ? playerActions : actions)[el.dataset.action];
    if (fn) fn(el);
  });

  $app.addEventListener("input", (e) => {
    const el = e.target;
    if (el.id !== "join-code") return;
    const pos = el.selectionStart;
    const before = el.value.slice(0, pos == null ? el.value.length : pos).replace(/\s+/g, "").length;
    const stripped = el.value.replace(/\s+/g, "");
    if (stripped !== el.value) {
      el.value = stripped;
      try { el.setSelectionRange(before, before); } catch (err) { /* ignore */ }
    }
    if (joinError) {
      joinError = "";
      render({ preserve: true });
    }
  });

  $app.addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.target;
    const input = form.querySelector("input");
    const value = input.value.trim();
    if (!value) return;
    if (form.dataset.joinCode != null) {
      const code = normalizeCode(value);
      if (isValidCode(code)) {
        joinError = "";
        location.href = joinUrl(code);
      } else {
        joinError = codeHint();
        render({ preserve: true });
        const el = document.getElementById("join-code");
        if (el) el.focus();
      }
    } else if (form.dataset.playerJoin != null) {
      playerJoin(value);
    } else if (form.dataset.playerCustom != null) {
      if (me.selected.length >= me.room.keep) return;
      if (me.hand.some((h) => h.toLowerCase() === value.toLowerCase())) { input.value = ""; input.placeholder = "That card is already here"; return; }
      me.hand.push(value);
      me.selected.push(me.hand.length - 1);
      saveMe(); render();
    } else if (form.dataset.addPlayer != null) {
      const all = state.teams.flatMap((t) => t.players.map((p) => p.toLowerCase()));
      if (all.includes(value.toLowerCase())) {
        input.value = ""; input.placeholder = `"${value}" is already playing`; input.focus();
        return;
      }
      state.teams[+form.dataset.addPlayer].players.push(value);
      input.value = "";
      save(); render();
      const again = $app.querySelector(`[data-add-player="${form.dataset.addPlayer}"] input`);
      if (again) again.focus();
    } else if (form.dataset.addCustom != null) {
      const d = state.draft;
      if (d.selected.length >= state.settings.keep) return;
      d.dealt.push(value);
      d.selected.push(d.dealt.length - 1);
      save(); render();
    }
  });

  $app.addEventListener("change", (e) => {
    const el = e.target;
    if (el.dataset.teamName != null) {
      state.teams[+el.dataset.teamName].name = el.value.trim() || `Team ${+el.dataset.teamName + 1}`;
      save(); render();
    } else if (el.dataset.setting) {
      const k = el.dataset.setting;
      if (k === "skips") state.settings.skips = el.checked;
      else {
        const v = parseInt(el.value, 10);
        const lim = { dealt: [1, 30], keep: [1, 30], seconds: [10, 300] }[k];
        state.settings[k] = isNaN(v) ? DEFAULT_SETTINGS[k] : Math.min(lim[1], Math.max(lim[0], v));
      }
      save(); render();
    }
  });

  if (playerMode) {
    bootPlayer();
    return;
  }

  // Phone joining needs the /api/room function (the Netlify site, or `npm run dev`).
  if (location.protocol.startsWith("http")) {
    fetch("/api/room?action=ping").then((r) => r.ok && r.json()).then((d) => {
      if (d && d.ok) { onlineAvailable = true; if (state.phase === "home" || state.phase === "setup") render({ preserve: true }); }
    }).catch(() => {});
  }

  // A page reload or locked phone during a turn comes back paused, not expired.
  if (state.phase === "turn" && state.turn && !state.turn.paused) {
    state.turn.remaining = timeLeft();
    state.turn.paused = state.turn.remaining > 0;
    save();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.phase === "turn") keepAwake(true);
  });

  // Keep the game across a page reload in hosts that provide hot state.
  const hot = window.claude && window.claude.hot;
  if (hot) {
    hot.snapshot(() => state);
    hot.ready((data) => { if (data && data.phase && data.settings) { state = data; save(); } render(); });
  } else {
    render();
  }
})();
