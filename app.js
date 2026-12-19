/* Monikers — pass-and-play party game.
 * One device is handed around: players draft secret cards, then teams take
 * timed turns giving clues across three rounds (describe, one word, charades).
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
  function render() {
    const views = {
      home: viewHome, setup: viewSetup, draftHandoff: viewDraftHandoff, draftPick: viewDraftPick,
      roundIntro: viewRoundIntro, handoff: viewHandoff, turn: viewTurn, summary: viewSummary,
      roundEnd: viewRoundEnd, gameOver: viewGameOver,
    };
    $app.innerHTML = (views[state.phase] || viewHome)();
    if (state.phase === "turn") startTicking(); else stopTicking();
    const focus = $app.querySelector("[autofocus]");
    if (focus && !("ontouchstart" in window)) focus.focus();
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
        <button class="ghost" data-action="howTo">How to play</button>
      </div>
      <div id="howto" class="panel" hidden>
        <p><b>Draft.</b> Each player privately gets ${state.settings.dealt} cards and keeps ${state.settings.keep} (you can write your own too). Everyone's picks go into the bowl.</p>
        ${ROUNDS.map((r, i) => `<p><b>Round ${i + 1}: ${r.name}.</b> ${r.rule}</p>`).join("")}
        <p><b>Turns.</b> Teams alternate. Hand the device to the clue-giver, who gets as many cards as possible before the timer runs out. A round ends when the bowl is empty; leftover time carries into the next round.</p>
        <p><b>Scoring.</b> 1 point per card guessed, every round. Highest total wins.</p>
      </div>`;
  }

  function viewSetup() {
    const s = state.settings;
    const playerCount = state.teams.reduce((n, t) => n + t.players.length, 0);
    const ready = state.teams.every((t) => t.players.length >= 1) && playerCount >= 2 && s.keep >= 1 && s.dealt >= s.keep;
    return `
      <div class="row"><h2>Set up</h2><button class="ghost" style="flex:0" data-action="home">✕</button></div>
      ${state.teams.map((t, i) => `
        <div class="panel team-panel ${teamCls(i)}">
          <div class="row">
            <input type="text" class="team-name-input" data-team-name="${i}" value="${esc(t.name)}" maxlength="24" aria-label="Team name">
            ${state.teams.length > 2 ? `<button class="ghost" style="flex:0" data-action="removeTeam" data-i="${i}" aria-label="Remove team">🗑</button>` : ""}
          </div>
          <div class="chips">${t.players.map((p, j) =>
            `<span class="chip">${esc(p)}<button data-action="removePlayer" data-i="${i}" data-j="${j}" aria-label="Remove ${esc(p)}">✕</button></span>`).join("") ||
            `<span class="muted small">No players yet</span>`}</div>
          <form class="row" data-add-player="${i}">
            <input type="text" placeholder="Add player name" maxlength="20" ${i === 0 ? "autofocus" : ""}>
            <button type="submit" style="flex:0">Add</button>
          </form>
        </div>`).join("")}
      <div class="row">
        ${state.teams.length < 4 ? `<button data-action="addTeam">+ Team</button>` : ""}
        <button data-action="shuffleTeams" ${playerCount < 2 ? "disabled" : ""}>🔀 Shuffle teams</button>
      </div>
      <div class="panel">
        <h3>Settings</h3>
        <label class="field">Cards dealt to each player <input type="number" min="1" max="30" data-setting="dealt" value="${s.dealt}"></label>
        <label class="field">Cards each player keeps <input type="number" min="1" max="30" data-setting="keep" value="${s.keep}"></label>
        <label class="field">Seconds per turn <input type="number" min="10" max="300" step="5" data-setting="seconds" value="${s.seconds}"></label>
        <label class="field">Allow skipping cards <input type="checkbox" data-setting="skips" ${s.skips ? "checked" : ""} style="width:24px;height:24px"></label>
        <p class="small muted">${playerCount} players × ${s.keep} cards = <b>${playerCount * s.keep}</b> cards in the bowl.</p>
      </div>
      <button class="primary big" data-action="startDraft" ${ready ? "" : "disabled"}>Start card draft →</button>
      ${ready ? "" : `<p class="small muted center">Every team needs at least one player, and players must keep no more cards than they are dealt.</p>`}`;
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
  function startDraft() {
    // Interleave teams so the device moves around the room.
    const order = [];
    const maxLen = Math.max(...state.teams.map((t) => t.players.length));
    for (let j = 0; j < maxLen; j++) state.teams.forEach((t, i) => { if (t.players[j]) order.push({ team: i, player: t.players[j] }); });
    state.draft = { order, idx: 0, pool: shuffle(window.WORD_BANK), dealt: [], selected: [], picks: [] };
    state.cards = [];
    setPhase("draftHandoff");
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
    state.draft.picks.forEach((p) => p.cards.forEach((text) => {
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
    home: () => setPhase("home"),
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
      state = freshState(state);
      setPhase("setup");
    },
    rematch: () => { state = freshState(state); startDraft(); },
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
    removePlayer: (el) => { state.teams[+el.dataset.i].players.splice(+el.dataset.j, 1); save(); render(); },
    shuffleTeams: () => {
      const all = shuffle(state.teams.flatMap((t) => t.players));
      state.teams.forEach((t) => (t.players = []));
      all.forEach((p, k) => state.teams[k % state.teams.length].players.push(p));
      save(); render();
    },
    startDraft: () => startDraft(),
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
    const fn = actions[el.dataset.action];
    if (fn) fn(el);
  });

  $app.addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.target;
    const input = form.querySelector("input");
    const value = input.value.trim();
    if (!value) return;
    if (form.dataset.addPlayer != null) {
      const all = state.teams.flatMap((t) => t.players.map((p) => p.toLowerCase()));
      if (all.includes(value.toLowerCase())) {
        input.value = ""; input.placeholder = `"${value}" is already playing`; input.focus();
        return;
      }
      state.teams[+form.dataset.addPlayer].players.push(value);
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

  // A page reload or locked phone during a turn comes back paused, not expired.
  if (state.phase === "turn" && state.turn && !state.turn.paused) {
    state.turn.remaining = timeLeft();
    state.turn.paused = state.turn.remaining > 0;
    if (!state.turn.paused) { state.phase = "turn"; }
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
