/* Petit Bac — 2 joueurs en temps réel via un relais MQTT public (WebSocket sécurisé).
   L'hôte (joueur 0) détient l'état de la partie, le sauvegarde et le publie (message "retenu") ;
   l'invité (joueur 1) envoie ses actions. Rafraîchir la page reprend la partie. */
(() => {
  "use strict";

  const DEFAULT_CATS = ["Prénom", "Pays", "Ville", "Animal", "Métier", "Fruit ou légume", "Objet", "Célébrité"];
  const PRESET_CATS = ["Prénom", "Pays", "Ville", "Animal", "Métier", "Fruit ou légume", "Objet", "Célébrité",
    "Marque", "Sport", "Film ou série", "Plat ou aliment", "Couleur", "Partie du corps", "Vêtement",
    "Instrument de musique", "Chanteur ou chanteuse", "Personnage de dessin animé", "Moyen de transport",
    "Fleur ou plante", "Footballeur", "Boisson", "Jeu ou jouet", "Super-héros", "Pièce de la maison",
    "Mot anglais", "Verbe", "Adjectif", "Insecte", "Capitale", "Personnage historique", "Dessert"];
  const MAX_CATS = 14;
  const ALL_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  const HARD = ["K", "Q", "W", "X", "Y", "Z"];
  const SPIN_MS = 4800;
  const COLORS = ["#ff5a4e", "#ffc23d", "#3d7bfd", "#22b573", "#a46cf5", "#ff8a3d", "#18b4c9", "#f25aa3"];

  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const joinCode = (params.get("partie") || "").trim().toUpperCase();

  const BROKERS = ["wss://broker.emqx.io:8084/mqtt", "wss://broker.hivemq.com:8884/mqtt", "wss://test.mosquitto.org:8081/mqtt"];
  const testBroker = params.get("broker");          // test local : ?broker=ws://127.0.0.1:8888
  const brokerList = testBroker ? [testBroker] : BROKERS;
  let brokerIdx = Math.min(+(params.get("s") || 0) || 0, brokerList.length - 1);
  const TOPIC = (c) => "petitbac-fr/v2/" + c;
  const pid = localStorage.getItem("pb-pid") || (() => { const v = Math.random().toString(36).slice(2, 12); localStorage.setItem("pb-pid", v); return v; })();

  let client = null, room = "";
  let isHost = false, me = 0;
  let S = null;             // état partagé (copie locale)
  let oppOnline = false;
  let localEndsAt = 0;
  let lastPlayKey = "";
  let lastSpinId = null;
  let wheelRot = 0, wheelLetters = [];
  let sentAnswersFor = "";

  /* ---------- utilitaires ---------- */
  const norm = (s) => (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").trim();
  const startsWith = (ans, letter) => {
    let n = norm(ans).replace(/^(l |le |la |les |un |une |des )/, "");
    if (norm(ans).startsWith(letter.toLowerCase())) return true;
    return n.startsWith(letter.toLowerCase());
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const code = () => Array.from({ length: 6 }, () => "ABCDEFGHJKMNPQRSTUVWXYZ23456789"[Math.floor(Math.random() * 31)]).join("");
  let toastT;
  function toast(msg) {
    const t = $("toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 2600);
  }
  function setStatus(txt, cls) { const s = $("status"); s.textContent = txt; s.className = "status " + cls; }
  function refreshStatus() {
    if (!client || !client.connected) return setStatus("Reconnexion…", "wait");
    if (!S || !S.players[1 - me]) return setStatus(isHost ? "En attente de l'adversaire" : "Connexion à la partie…", "wait");
    setStatus(oppOnline ? "Connecté" : pname(1 - me) + " hors ligne", oppOnline ? "on" : "off");
  }
  function show(view) {
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("hidden", v.id !== "v-" + view));
  }
  const store = {
    get: (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
    del: (k) => localStorage.removeItem(k),
  };
  function inviteUrl() {
    return location.origin + location.pathname + "?partie=" + room + (brokerIdx ? "&s=" + brokerIdx : "") + (testBroker ? "&broker=" + encodeURIComponent(testBroker) : "");
  }

  /* ---------- accueil ---------- */
  $("name").value = localStorage.getItem("pb-name") || "";
  if (joinCode) {
    $("btn-create").classList.add("hidden");
    $("btn-join").classList.remove("hidden");
    $("home-msg").textContent = "Tu es invité·e à une partie (code " + joinCode + "). Choisis ton pseudo !";
  }
  const getName = () => {
    const n = $("name").value.trim().slice(0, 16);
    if (!n) { $("home-err").textContent = "Entre un pseudo d'abord."; $("name").focus(); return null; }
    localStorage.setItem("pb-name", n); $("home-err").textContent = ""; return n;
  };
  $("name").addEventListener("keydown", (e) => { if (e.key === "Enter") (joinCode ? $("btn-join") : $("btn-create")).click(); });

  /* ---------- connexion au relais ---------- */
  function connect(onFirst, onFail, idx = brokerIdx, tried = 0) {
    if (typeof mqtt === "undefined") { onFail("Impossible de charger le module réseau. Vérifie ta connexion internet."); return; }
    setStatus("Connexion…", "wait");
    const base = TOPIC(room);
    const c = mqtt.connect(brokerList[idx], {
      clientId: "pb_" + pid + "_" + Math.random().toString(36).slice(2, 6),
      clean: true, keepalive: 20, connectTimeout: 7000, reconnectPeriod: 1500, resubscribe: true,
      will: { topic: base + "/presence/" + me, payload: "0", retain: true, qos: 1 },
    });
    let ok = false;
    const failT = setTimeout(() => {
      if (ok) return;
      c.end(true);
      // le relais ne répond pas : on essaie le suivant (seulement à la création de partie)
      if (isHost && !S && tried + 1 < brokerList.length) connect(onFirst, onFail, (idx + 1) % brokerList.length, tried + 1);
      else onFail("Le serveur de jeu ne répond pas. Réessaie dans un instant.");
    }, 9000);
    c.on("connect", () => {
      c.subscribe(isHost ? [base + "/act", base + "/presence/1"] : [base + "/state", base + "/presence/0"], { qos: 1 });
      c.publish(base + "/presence/" + me, "1", { retain: true, qos: 1 });
      if (!ok) { ok = true; clearTimeout(failT); brokerIdx = idx; client = c; onFirst(); }
      else if (isHost) broadcast(); else sendJoinIfNeeded(true);
      refreshStatus();
    });
    c.on("offline", refreshStatus);
    c.on("reconnect", () => setStatus("Reconnexion…", "wait"));
    c.on("message", (topic, payload) => {
      let m; const txt = payload.toString();
      if (topic.endsWith("/presence/" + (1 - me))) { oppOnline = txt === "1"; if (S) render(); refreshStatus(); return; }
      try { m = JSON.parse(txt); } catch (e) { return; }
      if (topic.endsWith("/act")) onAct(m); else if (topic.endsWith("/state")) onState(m);
    });
    window.addEventListener("pagehide", () => { try { c.publish(base + "/presence/" + me, "0", { retain: true, qos: 0 }); } catch (e) {} });
  }
  function connFail(msg) {
    $("home-err").textContent = msg; toast(msg);
    $("btn-create").disabled = false; $("btn-join").disabled = false;
    if (!S) { setStatus("Hors ligne", "off"); show("home"); }
  }

  /* hôte : création */
  $("btn-create").onclick = () => {
    const name = getName(); if (!name) return;
    isHost = true; me = 0; room = code();
    $("btn-create").disabled = true;
    connect(() => {
      S = newState(name); S.code = room;
      store.set("pb-host-" + room, true);
      history.replaceState(null, "", inviteUrl());
      showInvite();
      broadcast();
    }, connFail);
  };
  function showInvite() {
    $("invite-link").value = inviteUrl();
    $("invite").classList.remove("hidden");
    if (navigator.share) $("btn-share").classList.remove("hidden");
  }

  /* invité : rejoindre */
  let joinName = "", lastJoinSent = 0;
  $("btn-join").onclick = () => {
    const name = getName(); if (!name) return;
    $("btn-join").disabled = true;
    startGuest(name);
  };
  function startGuest(name) {
    isHost = false; me = 1; room = joinCode; joinName = name;
    store.set("pb-guest-" + room, name);
    show("lobby"); $("lobby-players").innerHTML = ""; $("lobby-wait").textContent = "Connexion à la partie…";
    $("settings").classList.add("hidden"); $("btn-start").classList.add("hidden");
    connect(() => sendJoinIfNeeded(true), connFail);
  }
  function sendJoinIfNeeded(force) {
    if (isHost || !client) return;
    if (S && S.players[1] && S.players[1].pid === pid && S.players[1].name === joinName) return;
    if (!force && Date.now() - lastJoinSent < 1500) return;
    lastJoinSent = Date.now();
    client.publish(TOPIC(room) + "/act", JSON.stringify({ t: "join", name: joinName, pid }), { qos: 1 });
  }

  /* reprise automatique après rafraîchissement */
  function resume() {
    if (!joinCode) return;
    const saved = store.get("pb-state-" + joinCode);
    if (store.get("pb-host-" + joinCode) && saved) {
      isHost = true; me = 0; room = joinCode; S = saved;
      showInvite(); render(); setStatus("Reconnexion…", "wait");
      connect(() => { rearmTimers(); broadcast(); }, (msg) => { toast(msg); setStatus("Hors ligne", "off"); });
      return;
    }
    const gName = store.get("pb-guest-" + joinCode);
    if (gName) { $("name").value = gName; startGuest(gName); }
  }

  /* ---------- réseau ---------- */
  function onAct(m) {
    if (!isHost || !S || !m || !m.t) return;
    if (m.t === "join") {
      const cur = S.players[1];
      if (cur && cur.pid !== m.pid && oppOnline) { broadcast(); return; } // partie complète
      const name = String(m.name || "Joueur").slice(0, 16);
      if (cur && cur.pid === m.pid) cur.name = name;
      else {
        S.players[1] = { name, score: 0, pid: m.pid };
        if (S.phase !== "lobby") { S.phase = "lobby"; S.round = 0; S.used = []; S.history = []; S.players[0].score = 0; }
        toast(name + " a rejoint la partie !");
      }
      oppOnline = true;
      broadcast(); return;
    }
    if (!S.players[1] || m.pid !== S.players[1].pid) return;
    if (m.t === "leave") { if (S.phase === "lobby" || S.phase === "end") { S.players[1] = null; S.phase = "lobby"; } broadcast(); return; }
    act(1, m);
  }
  function onState(m) {
    if (isHost || !m || !m.s) return;
    const st = m.s;
    if (st.players[1] && st.players[1].pid !== pid) {
      client.end(true); store.del("pb-guest-" + room);
      S = null; show("home"); $("btn-join").disabled = true;
      $("home-err").textContent = "Cette partie est déjà complète."; setStatus("Partie complète", "off");
      return;
    }
    S = st; render(); refreshStatus();
    sendJoinIfNeeded(false);
  }
  function send(m) {
    if (isHost) act(0, m);
    else if (client) client.publish(TOPIC(room) + "/act", JSON.stringify(Object.assign({ pid }, m)), { qos: 1 });
  }
  function broadcast() {
    if (!S) return;
    store.set("pb-state-" + room, S);
    if (client) client.publish(TOPIC(room) + "/state", JSON.stringify({ s: S }), { retain: true, qos: 1 });
    render(); refreshStatus();
  }
  function leave() {
    if (!confirm("Quitter la partie ?")) return;
    if (!isHost && client) send({ t: "leave" });
    if (isHost && client) client.publish(TOPIC(room) + "/state", "", { retain: true, qos: 1 });
    ["pb-host-", "pb-state-", "pb-guest-"].forEach((k) => store.del(k + room));
    Object.keys(localStorage).filter((k) => k.startsWith("pb-ans-" + room)).forEach((k) => localStorage.removeItem(k));
    setTimeout(() => { location.href = location.pathname + (testBroker ? "?broker=" + encodeURIComponent(testBroker) : ""); }, 300);
  }
  $("btn-leave").onclick = leave;

  /* ---------- logique (hôte uniquement) ---------- */
  function loadCustom() { try { return (JSON.parse(localStorage.getItem("pb-custom")) || []).slice(0, 20); } catch (e) { return []; } }
  function newState(name) {
    return {
      phase: "lobby", code: "",
      players: [{ name, score: 0, pid }, null],
      cats: DEFAULT_CATS.slice(), custom: loadCustom(), rounds: 5, time: 120, excludeHard: true,
      round: 0, used: [], letter: null, spin: null, endsAt: 0, playId: 0,
      answers: [null, null], valid: null, ready: [false, false], stopper: null, history: [],
    };
  }
  function available() {
    return ALL_LETTERS.filter((l) => !S.used.includes(l) && !(S.excludeHard && HARD.includes(l)));
  }
  let tickT = null, spinT = null;

  function act(p, m) {
    switch (m.t) {
      case "settings":
        if (p !== 0 || S.phase !== "lobby") return;
        Object.assign(S, m.v); break;
      case "start":
        if (p !== 0 || !S.players[1] || S.cats.length === 0) return;
        S.players.forEach((pl) => (pl.score = 0));
        S.round = 0; S.used = []; S.history = [];
        nextRound(); break;
      case "spin":
        if (S.phase !== "spin" || S.spin) return;
        const av = available();
        const idx = Math.floor(Math.random() * av.length);
        S.spin = { id: Math.random().toString(36).slice(2), letters: av, idx, jitter: (Math.random() - .5) * .7, extra: 5 + Math.floor(Math.random() * 3), by: p, at: Date.now() };
        S.letter = av[idx];
        rearmTimers();
        break;
      case "stop":
        if (S.phase !== "play") return;
        S.stopper = p; endPlay(); break;
      case "answers":
        if (S.phase !== "collect" || m.round !== S.round) return;
        S.answers[p] = sanitize(m.a);
        if (S.answers[0] && S.answers[1]) startReview();
        break;
      case "toggle":
        if (S.phase !== "review") return;
        const v = S.valid[m.p];
        if (v && m.c in v && S.answers[m.p][m.c]) v[m.c] = !v[m.c];
        break;
      case "ready":
        if (S.phase !== "review" && S.phase !== "end") return;
        S.ready[p] = true;
        if (S.ready[0] && S.ready[1]) {
          if (S.phase === "review") {
            commitScores();
            if (S.round >= S.rounds || available().length === 0) S.phase = "end";
            else nextRound();
            S.ready = [false, false];
          } else { S.phase = "lobby"; S.ready = [false, false]; S.round = 0; S.used = []; S.history = []; S.players.forEach((pl) => (pl.score = 0)); }
        }
        break;
      default: return;
    }
    broadcast();
  }
  function sanitize(a) {
    const o = {}; S.cats.forEach((c, i) => (o[i] = String((a && a[i]) || "").slice(0, 40).trim())); return o;
  }
  function nextRound() {
    S.round++; S.phase = "spin"; S.spin = null; S.letter = null;
    S.answers = [null, null]; S.valid = null; S.stopper = null; S.ready = [false, false];
  }
  function beginPlay() {
    if (S.phase !== "spin" || !S.spin) return;
    S.used.push(S.letter);
    S.phase = "play"; S.playId++;
    S.endsAt = S.time > 0 ? Date.now() + S.time * 1000 : 0;
    rearmTimers();
    broadcast();
  }
  function rearmTimers() {
    clearInterval(tickT); clearTimeout(spinT);
    if (S.phase === "spin" && S.spin) spinT = setTimeout(beginPlay, Math.max(0, S.spin.at + SPIN_MS + 900 - Date.now()));
    if (S.phase === "play" && S.endsAt) tickT = setInterval(() => {
      if (S.phase !== "play") return clearInterval(tickT);
      if (Date.now() >= S.endsAt) { S.stopper = -1; endPlay(); broadcast(); }
    }, 250);
  }
  function endPlay() { clearInterval(tickT); S.phase = "collect"; }
  function startReview() {
    S.valid = [{}, {}];
    [0, 1].forEach((p) => S.cats.forEach((c, i) => (S.valid[p][i] = !!S.answers[p][i] && startsWith(S.answers[p][i], S.letter))));
    S.phase = "review";
  }
  function points() {
    const pts = [{}, {}], tot = [0, 0];
    S.cats.forEach((c, i) => {
      const a = [0, 1].map((p) => S.valid[p][i] ? norm(S.answers[p][i]) : null);
      [0, 1].forEach((p) => {
        let v = 0;
        if (a[p]) v = a[p] === a[1 - p] ? 5 : (a[1 - p] ? 10 : 15);
        pts[p][i] = v; tot[p] += v;
      });
    });
    return { pts, tot };
  }
  function commitScores() {
    const { tot } = points();
    S.players[0].score += tot[0]; S.players[1].score += tot[1];
    S.history.push({ letter: S.letter, pts: tot });
  }

  /* ---------- rendu ---------- */
  function render() {
    if (!S) return;
    const phase = S.phase === "collect" ? "play" : S.phase;
    show(phase);
    $("btn-leave").classList.remove("hidden");
    ({ lobby: renderLobby, spin: renderSpin, play: renderPlay, review: renderReview, end: renderEnd })[phase]();
  }
  const pname = (p) => (S.players[p] ? S.players[p].name : "…");

  function renderLobby() {
    $("settings").classList.remove("hidden");
    const pl = $("lobby-players");
    pl.innerHTML = [0, 1].map((p) => S.players[p]
      ? `<div class="player p${p}"><span class="dot"></span>${esc(S.players[p].name)}<span class="tag">${p === 0 ? "hôte" : "invité"}${p === me ? " · toi" : oppOnline ? "" : " · hors ligne"}</span></div>`
      : `<div class="player empty"><span class="dot"></span>En attente d'un joueur…</div>`).join("");
    $("settings").classList.toggle("readonly", !isHost);
    $("set-rounds").value = S.rounds; $("set-time").value = S.time; $("set-hard").checked = S.excludeHard;
    $("set-rounds").disabled = $("set-time").disabled = $("set-hard").disabled = !isHost;
    $("cat-add").classList.toggle("hidden", !isHost);
    const pool = PRESET_CATS.concat(S.custom || []);
    S.cats.forEach((c) => { if (!pool.includes(c)) pool.push(c); });
    $("cat-count").textContent = `${S.cats.length} / ${MAX_CATS} choisies`;
    $("cat-list").innerHTML = pool.map((c) => {
      const on = S.cats.includes(c), mine = (S.custom || []).includes(c);
      return `<button type="button" class="chip ${on ? "on" : ""} ${mine ? "mine" : ""}" data-c="${esc(c)}" ${isHost ? "" : "disabled"}>${on ? "✓ " : ""}${esc(c)}${mine && isHost ? `<span class="del" data-del="${esc(c)}" title="Supprimer">×</span>` : ""}</button>`;
    }).join("");
    $("cat-order").innerHTML = S.cats.length ? "Dans la partie : " + S.cats.map(esc).join(" · ") : "Aucune catégorie choisie.";
    $("btn-start").classList.toggle("hidden", !isHost);
    $("btn-start").disabled = !S.players[1] || S.cats.length === 0;
    $("lobby-wait").textContent = isHost
      ? (S.players[1] ? "Tout le monde est là, c'est parti quand tu veux !" : "")
      : "L'hôte règle la partie et va la lancer…";
    if (!isHost) $("invite").classList.add("hidden");
  }

  function setSettings(v) { if (isHost) send({ t: "settings", v }); }
  $("set-rounds").onchange = (e) => setSettings({ rounds: +e.target.value });
  $("set-time").onchange = (e) => setSettings({ time: +e.target.value });
  $("set-hard").onchange = (e) => setSettings({ excludeHard: e.target.checked });
  $("cat-list").onclick = (e) => {
    if (!isHost) return;
    const del = e.target.closest("[data-del]");
    if (del) {
      const c = del.dataset.del;
      const custom = S.custom.filter((x) => x !== c);
      localStorage.setItem("pb-custom", JSON.stringify(custom));
      return setSettings({ custom, cats: S.cats.filter((x) => x !== c) });
    }
    const b = e.target.closest("button.chip"); if (!b) return;
    const c = b.dataset.c;
    if (S.cats.includes(c)) return setSettings({ cats: S.cats.filter((x) => x !== c) });
    if (S.cats.length >= MAX_CATS) return toast(MAX_CATS + " catégories maximum.");
    setSettings({ cats: S.cats.concat(c) });
  };
  const addCat = () => {
    let v = $("cat-new").value.trim().replace(/\s+/g, " ").slice(0, 28); if (!v || !isHost) return;
    v = v.charAt(0).toUpperCase() + v.slice(1);
    const pool = PRESET_CATS.concat(S.custom);
    const existing = pool.find((c) => norm(c) === norm(v));
    $("cat-new").value = "";
    if (existing) {
      if (S.cats.includes(existing)) return toast("Catégorie déjà choisie.");
      if (S.cats.length >= MAX_CATS) return toast(MAX_CATS + " catégories maximum.");
      return setSettings({ cats: S.cats.concat(existing) });
    }
    const custom = S.custom.concat(v).slice(-20);
    localStorage.setItem("pb-custom", JSON.stringify(custom));
    setSettings({ custom, cats: S.cats.length < MAX_CATS ? S.cats.concat(v) : S.cats });
    toast(`« ${v} » ajoutée !`);
  };
  $("btn-cat-add").onclick = addCat;
  $("cat-new").addEventListener("keydown", (e) => { if (e.key === "Enter") addCat(); });
  $("btn-start").onclick = () => send({ t: "start" });
  $("btn-copy").onclick = async () => {
    const i = $("invite-link");
    try { await navigator.clipboard.writeText(i.value); } catch (e) { i.select(); document.execCommand("copy"); }
    toast("Lien copié ! Envoie-le à ton adversaire.");
  };
  $("btn-share").onclick = () => navigator.share({ title: "Petit Bac", text: "Viens jouer au Petit Bac avec moi !", url: $("invite-link").value }).catch(() => {});

  /* --- roue --- */
  const cv = $("wheel"), ctx = cv.getContext("2d");
  function drawWheel(letters, rot) {
    const W = cv.width, R = W / 2 - 8, c = W / 2, n = letters.length, seg = (Math.PI * 2) / n;
    ctx.clearRect(0, 0, W, W);
    ctx.save(); ctx.translate(c, c);
    ctx.beginPath(); ctx.arc(0, 0, R + 6, 0, Math.PI * 2); ctx.fillStyle = "#2b2340"; ctx.fill();
    for (let i = 0; i < n; i++) {
      const a0 = rot + i * seg - Math.PI / 2;
      ctx.beginPath(); ctx.moveTo(0, 0); ctx.arc(0, 0, R, a0, a0 + seg); ctx.closePath();
      ctx.fillStyle = COLORS[i % COLORS.length]; ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,.55)"; ctx.lineWidth = 2; ctx.stroke();
      ctx.save(); ctx.rotate(a0 + seg / 2);
      ctx.fillStyle = "#fff"; ctx.font = `700 ${Math.min(40, 560 / n + 12)}px Fredoka, sans-serif`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.shadowColor = "rgba(0,0,0,.25)"; ctx.shadowBlur = 3;
      ctx.translate(R * 0.8, 0); ctx.rotate(Math.PI / 2); ctx.fillText(letters[i], 0, 0);
      ctx.restore();
    }
    for (let i = 0; i < n; i++) { // petits plots
      const a = rot + i * seg - Math.PI / 2;
      ctx.beginPath(); ctx.arc(Math.cos(a) * (R + 1), Math.sin(a) * (R + 1), 4, 0, Math.PI * 2); ctx.fillStyle = "#ffe9a8"; ctx.fill();
    }
    ctx.restore();
  }
  function renderSpin() {
    $("spin-round").textContent = `Manche ${S.round} / ${S.rounds}`;
    const sp = S.spin;
    if (!sp) {
      wheelLetters = available(); wheelRot = 0; lastSpinId = null;
      drawWheel(wheelLetters, 0); $("hub").textContent = "?";
      $("btn-spin").disabled = false; $("btn-spin").classList.remove("hidden");
      $("spin-msg").textContent = "N'importe quel joueur peut lancer la roue.";
      return;
    }
    $("btn-spin").disabled = true;
    if (sp.id === lastSpinId) return;
    lastSpinId = sp.id;
    const n = sp.letters.length, seg = (Math.PI * 2) / n;
    const target = Math.PI * 2 * sp.extra - (sp.idx + 0.5 + sp.jitter) * seg;
    const elapsed = Date.now() - (sp.at || Date.now());
    if (elapsed >= SPIN_MS) { // déjà tournée (ex : page rafraîchie)
      drawWheel(sp.letters, target); $("hub").textContent = S.letter;
      $("spin-msg").textContent = `La lettre est ${S.letter} ! Prépare-toi…`;
      return;
    }
    const t0 = performance.now() - Math.max(0, Math.min(elapsed, 1500));
    $("spin-msg").textContent = `${pname(sp.by)} fait tourner la roue…`;
    $("hub").textContent = "?";
    let lastSeg = -1;
    const frame = (t) => {
      const k = Math.min(1, (t - t0) / SPIN_MS);
      const e = 1 - Math.pow(1 - k, 4);
      const rot = target * e;
      drawWheel(sp.letters, rot);
      const under = ((Math.floor(((-rot % (Math.PI * 2)) + Math.PI * 4) % (Math.PI * 2) / seg)) % n + n) % n;
      if (under !== lastSeg) { lastSeg = under; $("hub").textContent = sp.letters[under]; tick(); }
      if (k < 1 && lastSpinId === sp.id) requestAnimationFrame(frame);
      else if (k >= 1) {
        $("hub").textContent = S.letter; $("hub").classList.remove("pop"); void $("hub").offsetWidth; $("hub").classList.add("pop");
        $("spin-msg").textContent = `La lettre est ${S.letter} ! Prépare-toi…`;
        ding();
      }
    };
    requestAnimationFrame(frame);
  }
  $("btn-spin").onclick = () => { $("btn-spin").disabled = true; unlockAudio(); send({ t: "spin" }); };

  /* --- sons --- */
  let ac = null;
  function unlockAudio() { try { ac = ac || new (window.AudioContext || window.webkitAudioContext)(); if (ac.state === "suspended") ac.resume(); } catch (e) {} }
  document.addEventListener("pointerdown", unlockAudio, { once: true });
  function beep(f, d, v = 0.05, type = "square") {
    if (!ac) return;
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = type; o.frequency.value = f; g.gain.value = v;
    g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + d);
    o.connect(g).connect(ac.destination); o.start(); o.stop(ac.currentTime + d);
  }
  const tick = () => beep(1400, 0.03, 0.02);
  const ding = () => { beep(880, 0.25, 0.08, "triangle"); setTimeout(() => beep(1320, 0.4, 0.08, "triangle"), 120); };

  /* --- jeu --- */
  let timerT = null;
  function renderPlay() {
    $("play-letter").textContent = S.letter;
    $("play-round").textContent = `Manche ${S.round} / ${S.rounds}`;
    const key = S.code + ":" + S.playId;
    const form = $("answers");
    if (key !== lastPlayKey) {
      lastPlayKey = key;
      form.innerHTML = S.cats.map((c, i) => `<label>${esc(c)}<input data-i="${i}" maxlength="40" placeholder="${esc(S.letter)}…" autocapitalize="words" autocorrect="off" spellcheck="false" enterkeyhint="next"></label>`).join("");
      const saved = store.get("pb-ans-" + room + "-" + S.playId) || {};
      form.querySelectorAll("input").forEach((i) => (i.value = saved[i.dataset.i] || ""));
      localEndsAt = S.endsAt || 0;
      updateStop();
      const first = form.querySelector("input"); if (first && matchMedia("(pointer:fine)").matches) first.focus();
      clearInterval(timerT); timerT = setInterval(updateTimer, 250); updateTimer();
    }
    if (S.phase === "collect") {
      clearInterval(timerT);
      form.querySelectorAll("input").forEach((i) => (i.disabled = true));
      $("btn-stop").disabled = true;
      $("timer").classList.remove("low");
      if (sentAnswersFor !== key) {
        sentAnswersFor = key;
        const who = S.stopper === -1 ? "Temps écoulé !" : S.stopper === me ? "Tu as dit STOP !" : pname(S.stopper) + " a dit STOP !";
        toast(who); ding();
      }
      // (r)envoie mes réponses tant que l'hôte ne les a pas reçues
      if (!S.answers[me]) {
        const a = {}; form.querySelectorAll("input").forEach((i) => (a[i.dataset.i] = i.value));
        send({ t: "answers", a, round: S.round });
      }
    }
  }
  function updateTimer() {
    const el = $("timer");
    if (!localEndsAt) { el.textContent = "∞"; return; }
    const ms = Math.max(0, localEndsAt - Date.now()), s = Math.ceil(ms / 1000);
    el.textContent = Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
    el.classList.toggle("low", s <= 10 && S.phase === "play");
  }
  function updateStop() {
    const ins = [...$("answers").querySelectorAll("input")];
    ins.forEach((i) => {
      i.classList.toggle("ok", !!i.value.trim() && startsWith(i.value, S.letter));
      i.classList.toggle("bad", !!i.value.trim() && !startsWith(i.value, S.letter));
    });
    const left = ins.filter((i) => !i.value.trim()).length;
    $("btn-stop").disabled = S.phase !== "play" || left > 0;
    $("stop-hint").textContent = left ? `Encore ${left} case${left > 1 ? "s" : ""} à remplir pour crier STOP.` : "Tout est rempli : crie STOP !";
  }
  $("answers").addEventListener("input", () => {
    updateStop();
    const a = {}; $("answers").querySelectorAll("input").forEach((i) => (a[i.dataset.i] = i.value));
    store.set("pb-ans-" + room + "-" + S.playId, a);
  });
  $("answers").addEventListener("submit", (e) => e.preventDefault());
  $("answers").addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return; e.preventDefault();
    const ins = [...$("answers").querySelectorAll("input")], i = ins.indexOf(e.target);
    if (ins[i + 1]) ins[i + 1].focus(); else if (!$("btn-stop").disabled) $("btn-stop").click();
  });
  $("btn-stop").onclick = () => { $("btn-stop").disabled = true; send({ t: "stop" }); };

  /* --- correction --- */
  function renderReview() {
    const { pts, tot } = points();
    $("review-title").textContent = `Correction — lettre ${S.letter}`;
    const cell = (p, i) => {
      const a = S.answers[p][i], who = `<span class="who p${p}">${esc(pname(p))}${me === p ? " (toi)" : ""}</span>`;
      if (!a) return `<div class="ans empty">${who}<span class="row"><span class="txt">—</span><span class="pts">0</span></span></div>`;
      const ok = S.valid[p][i];
      return `<button class="ans ${ok ? "valid" : "invalid"}" data-p="${p}" data-c="${i}">${who}<span class="row"><span class="txt">${esc(a)}</span><span class="pts">${ok ? "+" + pts[p][i] : "✗"}</span></span></button>`;
    };
    $("review-table").innerHTML = S.cats.map((c, i) => `<div class="rcat"><div class="rname">${esc(c)}</div><div class="rpair">${cell(0, i)}${cell(1, i)}</div></div>`).join("");
    $("review-scores").innerHTML = [0, 1].map((p) => `<div class="score p${p}">${esc(pname(p))}<b>+${tot[p]}</b><small>Total : ${S.players[p].score + tot[p]} pts</small></div>`).join("");
    const last = S.round >= S.rounds || available().length === 0;
    $("btn-next").textContent = last ? "Voir les résultats" : "Manche suivante";
    $("btn-next").disabled = S.ready[me];
    $("review-wait").textContent = S.ready[me] ? `En attente de ${pname(1 - me)}…` : S.ready[1 - me] ? `${pname(1 - me)} est prêt·e !` : "Barème : 15 pts si seul à répondre, 10 pts si réponse différente, 5 pts si même réponse.";
  }
  $("review-table").onclick = (e) => {
    const b = e.target.closest("button.ans"); if (!b) return;
    send({ t: "toggle", p: +b.dataset.p, c: +b.dataset.c });
  };
  $("btn-next").onclick = () => { $("btn-next").disabled = true; send({ t: "ready" }); };

  /* --- fin --- */
  function renderEnd() {
    const s = S.players.map((p) => p.score);
    const winner = s[0] === s[1] ? -1 : s[0] > s[1] ? 0 : 1;
    $("end-title").textContent = winner === -1 ? "Égalité parfaite !" : winner === me ? "Tu as gagné ! 🎉" : `${pname(winner)} a gagné !`;
    $("end-scores").innerHTML = [0, 1].map((p) => `<div class="score p${p} ${winner === p ? "win" : ""}">${winner === p ? "🏆 " : ""}${esc(pname(p))}<b>${s[p]}</b><small>points</small></div>`).join("");
    $("end-history").innerHTML = `<tr><th>Lettre</th><th>${esc(pname(0))}</th><th>${esc(pname(1))}</th></tr>` +
      S.history.map((h) => `<tr><td>${h.letter}</td><td>${h.pts[0]}</td><td>${h.pts[1]}</td></tr>`).join("");
    $("btn-again").disabled = S.ready[me];
    $("end-wait").textContent = S.ready[me] ? `En attente de ${pname(1 - me)}…` : S.ready[1 - me] ? `${pname(1 - me)} veut rejouer !` : "";
  }
  $("btn-again").onclick = () => { $("btn-again").disabled = true; send({ t: "ready" }); };

  drawWheel(ALL_LETTERS.filter((l) => !HARD.includes(l)), 0);
  resume();
  window.addEventListener("beforeunload", (e) => { if (S && S.phase !== "lobby" && S.phase !== "end") { e.preventDefault(); e.returnValue = ""; } });
})();
