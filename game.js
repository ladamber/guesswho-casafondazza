/* Guess Who: casa Fondazza edition
 * Gioco in HTML + CSS + JavaScript puro.
 * I personaggi e le domande sono in data.js
 * La modalità online scambia i messaggi tramite broker MQTT pubblici (libreria mqtt.min.js), caricata solo quando serve.
 */
(function () {
  'use strict';

  var Q = window.QUESTIONS;
  var C = window.CHARACTERS;

  var app = document.getElementById('app');
  var modalRoot = document.getElementById('modal-root');
  var state = null;
  var net = null;   // connessione online (null se non si gioca online)

  /* Difficoltà del computer (modificabile):
   * AI_RANDOMNESS = probabilità che scelga una domanda a caso invece di quella migliore (0 = fortissimo, 1 = a caso)
   * AI_EARLY_GUESS = probabilità che tenti di indovinare quando restano 2 candidati */
  var AI_RANDOMNESS = 0.55;
  var AI_EARLY_GUESS = 0.3;

  /* Impostazioni della connessione online */
  var BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
  var TOPIC_BASE = 'fondazza-indovinachi/v1/';
  var CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var CODE_LEN = 5;
  var MQTT_SOURCES = ['mqtt.min.js?v=1', 'https://cdn.jsdelivr.net/npm/mqtt@4.3.7/dist/mqtt.min.js', 'https://unpkg.com/mqtt@4.3.7/dist/mqtt.min.js'];

  /* ---------- utilità ---------- */
  function $(sel) { return document.querySelector(sel); }
  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function charById(id) { return C[id - 1]; }
  function isYes(charId, qi) { return charById(charId).a.charAt(qi) === '1'; }
  function rand(n) { return Math.floor(Math.random() * n); }
  function pickRandom(arr) { return arr[rand(arr.length)]; }

  /* ---------- finestre ---------- */
  function openModal(html, cls, dismissable) {
    closeModal();
    var wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = '<div class="modal ' + (cls || '') + '" role="dialog" aria-modal="true">' + html + '</div>';
    if (dismissable) {
      wrap.addEventListener('click', function (e) { if (e.target === wrap) closeModal(); });
    }
    modalRoot.appendChild(wrap);
    return wrap.firstElementChild;
  }
  function closeModal() { modalRoot.innerHTML = ''; }

  function showRules() {
    var m = openModal(
      '<h2>Come si gioca</h2>' +
      '<ol>' +
      '<li>Ogni giocatore ha un <strong>personaggio segreto</strong> scelto tra le 28 tessere.</li>' +
      '<li>Al tuo turno scegli <strong>una domanda</strong> dalla lista: la risposta è sempre <strong>SÌ</strong> o <strong>NO</strong> e si riferisce al personaggio segreto dell\'avversario.</li>' +
      '<li>Clicca sulle tessere per <strong>abbassarle</strong> quando non sono più compatibili con le risposte (ricliccale per rialzarle). Se vuoi, puoi attivare l\'abbassamento automatico.</li>' +
      '<li>Premi <strong>Fine turno</strong> per passare la mano.</li>' +
      '<li>Quando pensi di aver capito, premi <strong>Indovina il personaggio</strong> e clicca sulla tessera: se sbagli, perdi!</li>' +
      '</ol>' +
      '<p><strong>Da solo</strong>: giochi contro il computer. Anche lui ha un personaggio segreto (il tuo si vede nel pannello a destra) e ti farà delle domande.</p>' +
      '<p><strong>In due</strong>: si gioca online, ognuno dal proprio dispositivo. Uno crea la partita e riceve un codice, l\'altro lo inserisce (o apre il link) dal proprio dispositivo. Serve la connessione a internet e la pagina deve restare aperta per tutta la partita.</p>' +
      '<div class="modal-actions"><button class="btn" id="rules-close">Ho capito</button></div>',
      'rules', true);
    m.querySelector('#rules-close').addEventListener('click', closeModal);
  }

  /* ---------- menu ---------- */
  function showMenu() {
    leaveOnline();
    state = null;
    closeModal();
    var thumbs = '';
    var ids = [];
    while (ids.length < 7) {
      var r = rand(C.length) + 1;
      if (ids.indexOf(r) === -1) ids.push(r);
    }
    ids.forEach(function (id) { thumbs += '<img src="' + charById(id).img + '" alt="" loading="lazy">'; });

    app.innerHTML =
      '<section class="menu">' +
      '<p class="lead">Chi si nasconde dietro la tessera segreta? Fai le domande giuste, abbassa le tessere e indovina il coinquilino di casa Fondazza prima del tuo avversario.</p>' +
      '<div class="menu-buttons">' +
      '<button class="btn big" id="m-solo">Gioca da solo<small>contro il computer</small></button>' +
      '<button class="btn btn-green big" id="m-online">Gioca in due<small>online, su dispositivi diversi, con un codice</small></button>' +
      '</div>' +
      '<p style="margin-top:22px"><button class="btn btn-ghost" id="m-rules">Regole</button></p>' +
      '<div class="preview-strip">' + thumbs + '</div>' +
      '</section>';
    $('#m-solo').addEventListener('click', startSolo);
    $('#m-online').addEventListener('click', function () { showOnlineLobby(); });
    $('#m-rules').addEventListener('click', showRules);
  }

  /* ---------- creazione partita ---------- */
  function newPlayer(name, secret, cpu) {
    return { name: name, secret: secret, cpu: !!cpu, flipped: {}, asked: {}, askedCount: 0, log: [], cand: null };
  }

  function baseState(mode, players) {
    return {
      mode: mode,       // 'solo' | 'online'
      players: players,
      asked: false,
      guessing: false,
      over: false,
      busy: false,      // il computer sta pensando / si aspetta l'esito di un'ipotesi
      waitAnswer: false,// online: si aspetta la risposta a una domanda
      myTurn: true,     // online: è il mio turno?
      auto: false,
      log: [],          // cronologia condivisa (solo e online)
      lastBanner: null
    };
  }

  function startSolo() {
    var me = rand(C.length) + 1;
    var cpu;
    do { cpu = rand(C.length) + 1; } while (cpu === me);
    var cpuPlayer = newPlayer('Computer', cpu, true);
    cpuPlayer.cand = C.map(function (c) { return c.id; });
    state = baseState('solo', [newPlayer('Tu', me, false), cpuPlayer]);
    renderGame();
  }

  function showWait(title, text, cancelLabel, cancelCb) {
    closeModal();
    app.innerHTML =
      '<section class="pass"><div class="pass-box">' +
      '<h2>' + title + '</h2><p>' + text + '</p>' +
      '<div class="spinner" aria-hidden="true"></div>' +
      '<p id="net-msg" class="hint"></p>' +
      (cancelLabel ? '<p style="margin-top:20px"><button class="btn btn-ghost" id="wait-cancel">' + cancelLabel + '</button></p>' : '') +
      '</div></section>';
    if (cancelLabel) $('#wait-cancel').addEventListener('click', cancelCb);
  }

  function buildBoard(container, onCardClick, flipped) {
    container.innerHTML = '';
    C.forEach(function (c) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'card' + (flipped && flipped[c.id] ? ' down' : '');
      b.setAttribute('data-id', c.id);
      b.setAttribute('aria-label', c.name);
      b.title = c.name;
      b.innerHTML =
        '<div class="card-inner">' +
        '<img class="front" src="' + c.img + '" alt="' + esc(c.name) + '" draggable="false">' +
        '<div class="back">Casa<br>Fondazza</div>' +
        '</div>';
      b.addEventListener('click', function () { onCardClick(c.id, b); });
      container.appendChild(b);
    });
  }

  /* ---------- schermata di gioco ---------- */
  function viewer() { return state.players[0]; }
  function opponent() { return state.players[1]; }
  function oppName() { return state.players[1].name; }

  function renderGame() {
    closeModal();
    var me = viewer();
    var sc = charById(me.secret);
    app.innerHTML =
      '<section class="game">' +
      '<div class="status" id="status"></div>' +
      '<div class="layout">' +
      '<div class="board" id="board"></div>' +
      '<aside class="panel">' +
      '<div class="secret-box"><img src="' + sc.img + '" alt=""><div>Il tuo personaggio segreto<strong>' + esc(sc.name) + '</strong></div></div>' +
      '<div class="answer-banner" id="answer">Scegli una domanda per iniziare.</div>' +
      '<h2>Fai una domanda</h2>' +
      '<div class="questions" id="questions"></div>' +
      '<label class="auto"><input type="checkbox" id="auto"> Abbassa automaticamente le tessere</label>' +
      '<div class="actions">' +
      '<button class="btn btn-teal" id="btn-guess">Indovina il personaggio</button>' +
      '<button class="btn btn-green" id="btn-end">Fine turno</button>' +
      '</div>' +
      '<h3>Cronologia</h3>' +
      '<ul class="log" id="log"></ul>' +
      '</aside>' +
      '</div>' +
      '<div class="footer-actions">' +
      '<button class="btn btn-ghost" id="btn-rules">Regole</button>' +
      '<button class="btn btn-ghost" id="btn-new">' + (state.mode === 'online' ? 'Abbandona la partita' : 'Nuova partita') + '</button>' +
      '</div>' +
      '</section>';

    buildBoard($('#board'), onBoardClick, me.flipped);
    $('#auto').checked = state.auto;
    $('#auto').addEventListener('change', function (e) { state.auto = e.target.checked; });
    $('#btn-guess').addEventListener('click', toggleGuess);
    $('#btn-end').addEventListener('click', endTurn);
    $('#btn-rules').addEventListener('click', showRules);
    $('#btn-new').addEventListener('click', askNewGame);

    if (state.lastBanner && state.lastBanner.owner === me) {
      setBanner(state.lastBanner.q, state.lastBanner.ans, state.lastBanner.text);
    }
    refreshUI();
  }

  function refreshUI() {
    renderStatus();
    renderQuestions();
    renderLog();
    updateButtons();
  }

  function renderStatus() {
    var el = $('#status');
    if (!el) return;
    el.className = 'status';
    if (state.over) { el.textContent = 'Partita terminata'; return; }
    if (state.mode === 'online') {
      var on = esc(oppName());
      if (state.busy) { el.innerHTML = 'In attesa dell\'esito della tua ipotesi…'; el.classList.add('busy'); return; }
      if (state.waitAnswer) { el.innerHTML = 'In attesa della risposta di ' + on + '…'; el.classList.add('busy'); return; }
      if (!state.myTurn) { el.innerHTML = 'Turno di ' + on + ' — nel frattempo puoi abbassare le tessere'; el.classList.add('busy'); return; }
      if (state.guessing) { el.textContent = 'Clicca la tessera che pensi sia quella giusta'; el.classList.add('guess'); return; }
      el.textContent = state.asked ? 'Abbassa le tessere e poi premi “Fine turno”' : 'Il tuo turno: fai una domanda o prova a indovinare';
      return;
    }
    if (state.busy) { el.textContent = 'Il computer sta pensando…'; el.classList.add('busy'); return; }
    if (state.guessing) {
      el.textContent = 'Clicca la tessera che pensi sia quella giusta';
      el.classList.add('guess');
      return;
    }
    el.textContent = state.asked ? 'Abbassa le tessere e poi premi “Fine turno”' : 'Il tuo turno: fai una domanda o prova a indovinare';
  }

  function canAct() {
    // l'utente può fare domande / indovinare adesso?
    if (state.over || state.busy) return false;
    if (state.mode === 'online' && (!state.myTurn || state.waitAnswer)) return false;
    return true;
  }

  function renderQuestions() {
    var box = $('#questions');
    if (!box) return;
    var p = viewer();
    box.innerHTML = '';
    var act = canAct();
    Q.forEach(function (q, i) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'q' + (p.asked[i] ? ' done' : '');
      b.textContent = q;
      b.disabled = !!(p.asked[i] || state.asked || !act);
      b.addEventListener('click', function () { ask(i); });
      box.appendChild(b);
    });
  }

  function currentLog() { return state.log; }

  function renderLog() {
    var ul = $('#log');
    if (!ul) return;
    var entries = currentLog();
    if (!entries.length) { ul.innerHTML = '<li class="empty">Nessuna domanda ancora.</li>'; return; }
    ul.innerHTML = entries.map(function (e) {
      var who = '<span class="who">' + (e.who === 'cpu' ? (state.mode === 'solo' ? 'Computer' : esc(oppName())) : 'Tu') + '</span>';
      var note = e.who === 'cpu' ? ' <em>(sul tuo personaggio)</em>' : '';
      return '<li class="' + (e.who === 'cpu' ? 'cpu' : '') + '">' + who + esc(Q[e.q]) + note +
        ' <span class="ans ' + (e.ans ? 'yes' : 'no') + '">' + (e.ans ? 'SÌ' : 'NO') + '</span></li>';
    }).join('');
  }

  function updateButtons() {
    var g = $('#btn-guess'), e = $('#btn-end');
    if (!g || !e) return;
    var p = viewer();
    var act = canAct();
    var noMore = p.askedCount >= Q.length;
    g.disabled = !act;
    g.textContent = state.guessing ? 'Annulla' : 'Indovina il personaggio';
    e.disabled = !(act && !state.guessing && (state.asked || noMore));
    var board = $('#board');
    if (board) board.classList.toggle('guess-mode', state.guessing);
  }

  function setBanner(qi, ans, text) {
    var el = $('#answer');
    if (!el) return;
    el.className = 'answer-banner ' + (ans ? 'yes' : 'no');
    el.innerHTML = (text ? esc(text) + '<br>' : '') + esc(Q[qi]) + '<span class="big-answer">' + (ans ? 'SÌ' : 'NO') + '</span>';
  }

  function onBoardClick(id, node) {
    if (state.over || state.busy) return;
    if (state.guessing) {
      if (node.classList.contains('down') || !canAct()) return;
      confirmGuess(id);
      return;
    }
    var p = viewer();
    var down = !node.classList.contains('down');
    node.classList.toggle('down', down);
    if (down) p.flipped[id] = true; else delete p.flipped[id];
  }

  function toggleGuess() {
    if (!canAct()) return;
    state.guessing = !state.guessing;
    refreshUI();
  }

  /* ---------- domande ---------- */
  function ask(i) {
    if (state.asked || !canAct()) return;
    var p = viewer();
    if (p.asked[i]) return;
    if (state.mode === 'online') {
      state.waitAnswer = true;
      state.pendingQ = i;
      send({ type: 'ask', q: i });
      refreshUI();
      return;
    }
    recordAnswer(i, isYes(opponent().secret, i));
  }

  // Registra la risposta a una mia domanda (in tutte le modalità)
  function recordAnswer(i, ans) {
    var p = viewer();
    p.asked[i] = true;
    p.askedCount++;
    state.asked = true;
    state.waitAnswer = false;
    var entry = { who: 'me', q: i, ans: ans };
    state.log.unshift(entry);
    state.lastBanner = { owner: p, q: i, ans: ans };
    setBanner(i, ans);
    if (state.auto) autoFlip(i, ans);
    refreshUI();
  }

  function autoFlip(qi, ans) {
    var p = viewer();
    C.forEach(function (c) {
      if (isYes(c.id, qi) !== ans) {
        p.flipped[c.id] = true;
        var node = document.querySelector('.card[data-id="' + c.id + '"]');
        if (node) node.classList.add('down');
      }
    });
  }

  /* ---------- fine turno ---------- */
  function endTurn() {
    var p = viewer();
    if (!canAct()) return;
    if (!(state.asked || p.askedCount >= Q.length)) return;
    state.guessing = false;
    if (state.mode === 'online') {
      state.asked = false;
      state.myTurn = false;
      send({ type: 'endturn' });
      refreshUI();
      return;
    }
    state.asked = false;
    computerTurn();
  }

  /* ---------- computer ---------- */
  function computerTurn() {
    state.busy = true;
    refreshUI();
    setTimeout(function () {
      if (!state || state.over || state.mode !== 'solo') return;
      var cpu = state.players[1];
      var me = state.players[0];
      var cand = cpu.cand;
      var n = cand.length;

      var shouldGuess = n === 1 || (n === 2 && Math.random() < AI_EARLY_GUESS);
      var options = [];
      if (!shouldGuess) {
        for (var qi = 0; qi < Q.length; qi++) {
          if (cpu.asked[qi]) continue;
          var k = 0;
          for (var j = 0; j < n; j++) if (isYes(cand[j], qi)) k++;
          if (k === 0 || k === n) continue;
          options.push({ q: qi, score: Math.abs(k - n / 2) });
        }
        if (!options.length) shouldGuess = true;
      }

      if (shouldGuess) {
        computerGuess(pickRandom(cand));
        return;
      }

      options.sort(function (a, b) { return a.score - b.score; });
      var choice = Math.random() < AI_RANDOMNESS ? pickRandom(options) : pickRandom(options.slice(0, 2));
      var ans = isYes(me.secret, choice.q);
      cpu.asked[choice.q] = true;
      cpu.askedCount++;
      cpu.cand = cand.filter(function (id) { return isYes(id, choice.q) === ans; });
      state.log.unshift({ who: 'cpu', q: choice.q, ans: ans });
      state.lastBanner = { owner: me, q: choice.q, ans: ans, text: 'Il computer chiede (sul tuo personaggio):' };
      state.busy = false;
      setBanner(choice.q, ans, 'Il computer chiede (sul tuo personaggio):');
      refreshUI();
    }, 1200);
  }

  function computerGuess(id) {
    var me = state.players[0];
    var c = charById(id);
    state.busy = false;
    state.over = true;
    refreshUI();
    if (id === me.secret) {
      var m = openModal(
        '<h2>Il computer ha indovinato!</h2>' +
        '<p>Il tuo personaggio segreto era <strong>' + esc(c.name) + '</strong>.</p>' +
        '<img class="mini" src="' + c.img + '" alt="">' +
        '<p>Hai perso, ma puoi sempre prenderti la rivincita.</p>' +
        endButtons(), 'lose');
      bindEndButtons(m);
    } else {
      var s = charById(me.secret);
      var m2 = openModal(
        '<h2>Il computer ha sbagliato!</h2>' +
        '<p>Pensava che il tuo personaggio fosse <strong>' + esc(c.name) + '</strong>, ma era <strong>' + esc(s.name) + '</strong>.</p>' +
        '<img class="mini" src="' + s.img + '" alt="">' +
        '<p>Hai vinto!</p>' + endButtons(), 'win');
      bindEndButtons(m2);
    }
  }

  /* ---------- ipotesi finale ---------- */
  function confirmGuess(id) {
    var c = charById(id);
    var m = openModal(
      '<h2>Sei sicuro?</h2>' +
      '<p>Pensi che il personaggio segreto sia <strong>' + esc(c.name) + '</strong>?</p>' +
      '<img class="mini" src="' + c.img + '" alt="">' +
      '<p>Se sbagli, perdi la partita.</p>' +
      '<div class="modal-actions">' +
      '<button class="btn btn-green" id="g-yes">Sì, è lui/lei</button>' +
      '<button class="btn btn-ghost" id="g-no">No, aspetta</button>' +
      '</div>');
    m.querySelector('#g-no').addEventListener('click', closeModal);
    m.querySelector('#g-yes').addEventListener('click', function () { resolveGuess(id); });
  }

  function endButtons() {
    if (state && state.mode === 'online') {
      return '<div class="modal-actions">' +
        '<button class="btn btn-green" id="e-again">Rivincita</button>' +
        '<button class="btn btn-ghost" id="e-menu">Esci</button>' +
        '</div>';
    }
    return '<div class="modal-actions">' +
      '<button class="btn btn-green" id="e-again">Nuova partita</button>' +
      '<button class="btn btn-ghost" id="e-menu">Menu</button>' +
      '</div>';
  }
  function bindEndButtons(m) {
    m.querySelector('#e-again').addEventListener('click', function () {
      if (state && state.mode === 'online') { requestRematch(m.querySelector('#e-again')); return; }
      startSolo();
    });
    m.querySelector('#e-menu').addEventListener('click', showMenu);
  }

  function winModal(who, secret) {
    var m = openModal(
      '<div class="confetti">🎉 🎊 🎉</div>' +
      '<img class="morandi" src="morandi.jpg" alt="Morandi">' +
      '<h2>HAI VINTO! Morandi è fiero di te!</h2>' +
      '<p>' + who + ' indovinato: era <strong>' + esc(secret.name) + '</strong>!</p>' +
      '<img class="mini" src="' + secret.img + '" alt="' + esc(secret.name) + '">' +
      endButtons(), 'win');
    bindEndButtons(m);
  }

  function resolveGuess(id) {
    var guessed = charById(id);
    if (state.mode === 'online') {
      // la risposta arriva dall'avversario: il suo personaggio resta sul suo dispositivo
      closeModal();
      state.busy = true;
      state.guessing = false;
      state.pendingGuess = id;
      send({ type: 'guess', id: id });
      refreshUI();
      return;
    }
    var opp = opponent();
    var secret = charById(opp.secret);
    state.over = true;
    state.guessing = false;
    refreshUI();
    if (id === opp.secret) {
      winModal('Hai', secret);
    } else {
      var m2 = openModal(
        '<h2>Ops, non è ' + esc(guessed.name) + '</h2>' +
        '<p>Hai perso!</p>' +
        '<p>Il personaggio segreto del computer era <strong>' + esc(secret.name) + '</strong>.</p>' +
        '<img class="mini" src="' + secret.img + '" alt="' + esc(secret.name) + '">' +
        endButtons(), 'lose');
      bindEndButtons(m2);
    }
  }

  function askNewGame() {
    var online = state && state.mode === 'online';
    var m = openModal(
      '<h2>' + (online ? 'Vuoi abbandonare?' : 'Vuoi ricominciare?') + '</h2>' +
      '<p>' + (online ? 'La partita online verrà interrotta.' : 'La partita in corso andrà persa.') + '</p>' +
      '<div class="modal-actions">' +
      '<button class="btn btn-green" id="n-yes">' + (online ? 'Sì, esco' : 'Sì, torna al menu') + '</button>' +
      '<button class="btn btn-ghost" id="n-no">No, continua</button>' +
      '</div>');
    m.querySelector('#n-no').addEventListener('click', closeModal);
    m.querySelector('#n-yes').addEventListener('click', showMenu);
  }

  /* =====================================================================
   *  MODALITÀ ONLINE (due dispositivi, codice di condivisione)
   *  Ogni dispositivo tiene il proprio personaggio segreto: all'avversario
   *  arrivano solo le domande, le risposte e le ipotesi.
   * ===================================================================== */

  function makeCode() {
    var s = '';
    for (var i = 0; i < CODE_LEN; i++) s += CODE_CHARS.charAt(rand(CODE_CHARS.length));
    return s;
  }
  function normalizeCode(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

  function loadMqtt(cb) {
    if (window.mqtt) { cb(null); return; }
    var i = 0;
    (function next() {
      if (i >= MQTT_SOURCES.length) { cb(new Error('libreria mqtt non disponibile')); return; }
      var s = document.createElement('script');
      s.src = MQTT_SOURCES[i++];
      s.onload = function () { if (window.mqtt) cb(null); else next(); };
      s.onerror = next;
      document.head.appendChild(s);
    })();
  }

  function leaveOnline() {
    if (!net) return;
    var n = net;
    net = null;
    n.closing = true;
    try { if (n.tx) n.tx.close(); } catch (e) { /* ignora */ }
  }

  function send(msg) {
    if (net && net.tx) { try { net.tx.send(msg); } catch (e) { /* ignora */ } }
  }

  /* Trasporto: messaggi scambiati tramite broker MQTT pubblici (WebSocket).
   * Si usano più broker in parallelo e i messaggi doppi vengono scartati.
   * role: 'h' (chi crea la stanza) o 'g' (chi entra). */
  function openNet(code, role, onMsg, onState) {
    var other = role === 'h' ? 'g' : 'h';
    var sid = Math.random().toString(36).slice(2, 9);
    var base = TOPIC_BASE + code + '/';
    var seen = {}, clients = [], pend = [], timers = {};
    var seq = 0, peerId = null, joined = false, lastRx = Date.now(), tries = 0, closed = false;

    function live() { return clients.filter(function (c) { return c.connected; }); }
    function pub(env) {
      var l = live();
      if (!l.length) pend.push(env);
      else l.forEach(function (c) { c.publish(base + role, env, { qos: 1 }); });
    }
    function raw(d) { pub(JSON.stringify({ i: sid, s: seq++, to: peerId, d: d })); }
    function open() { if (!joined) { joined = true; onState('open'); } }
    function recv(b) {
      var e;
      try { e = JSON.parse(b.toString()); } catch (x) { return; }
      var k = e.i + ':' + e.s;
      if (seen[k]) return;
      seen[k] = 1;
      if (role === 'h') {
        if (e.d.t === 'hello' && !peerId) peerId = e.i;
        if (e.i !== peerId) return;
      } else if (e.to !== sid) return;
      lastRx = Date.now();
      var d = e.d;
      if (d.t === 'hello') { raw({ t: 'welcome' }); open(); }
      else if (d.t === 'welcome') open();
      else if (d.t !== 'p') onMsg(d);
    }
    function hello() {
      if (timers.h) return;
      function go() {
        if (joined) { clearInterval(timers.h); return; }
        if (++tries > 10) { clearInterval(timers.h); onState('timeout'); return; }
        raw({ t: 'hello' });
      }
      timers.h = setInterval(go, 1500);
      go();
    }
    BROKERS.forEach(function (u) {
      var c = window.mqtt.connect(u, { clientId: 'fz_' + sid + Math.random().toString(36).slice(2, 5), connectTimeout: 8000, reconnectPeriod: 3000 });
      c.on('connect', function () {
        c.subscribe(base + other, { qos: 1 }, function () {
          while (pend.length) pub(pend.shift());
          if (role === 'g' && !joined) hello();
        });
        onState('srv', live().length);
      });
      c.on('message', function (t, b) { recv(b); });
      c.on('close', function () { if (!closed) onState('srv', live().length); });
      c.on('error', function () { /* ignora */ });
      clients.push(c);
    });
    timers.p = setInterval(function () {
      if (joined) {
        raw({ t: 'p' });
        if (Date.now() - lastRx > 25000) { clearInterval(timers.p); onState('lost'); }
      }
    }, 5000);
    timers.s = setTimeout(function () { if (!live().length) onState('noserver'); }, 12000);
    return {
      send: raw,
      close: function () {
        closed = true;
        Object.keys(timers).forEach(function (k) { clearInterval(timers[k]); clearTimeout(timers[k]); });
        clients.forEach(function (c) { try { c.end(true); } catch (e) { /* ignora */ } });
      }
    };
  }

  function showOnlineLobby(prefillCode, errorText) {
    leaveOnline();
    state = null;
    closeModal();
    var savedName = '';
    try { savedName = window.localStorage.getItem('gwf-name') || ''; } catch (e) { /* ignora */ }
    app.innerHTML =
      '<section class="setup lobby">' +
      '<h2 style="margin-top:0;text-align:center">Gioca in due</h2>' +
      '<label for="o-name">Il tuo nome</label>' +
      '<input type="text" id="o-name" maxlength="20" placeholder="Come ti chiami?" value="' + esc(savedName) + '">' +
      (errorText ? '<p class="error">' + esc(errorText) + '</p>' : '') +
      '<div class="lobby-block"><h3>Crea una partita</h3>' +
      '<p>Riceverai un codice da mandare all\'altro giocatore.</p>' +
      '<button class="btn btn-green" id="o-create">Crea partita</button></div>' +
      '<div class="lobby-block"><h3>Unisciti a una partita</h3>' +
      '<p>Inserisci il codice che ti ha mandato l\'altro giocatore.</p>' +
      '<input type="text" id="o-code" class="code-input" maxlength="9" placeholder="CODICE" autocapitalize="characters" autocomplete="off" value="' + esc(prefillCode || '') + '">' +
      '<button class="btn" id="o-join">Unisciti</button></div>' +
      '<div class="row"><button class="btn btn-ghost" id="o-back">Indietro</button></div>' +
      '</section>';
    $('#o-back').addEventListener('click', function () {
      if (window.history && window.history.replaceState) window.history.replaceState(null, '', window.location.pathname + window.location.search);
      showMenu();
    });
    function getName() {
      var n = $('#o-name').value.trim() || 'Giocatore';
      try { window.localStorage.setItem('gwf-name', n); } catch (e) { /* ignora */ }
      return n;
    }
    $('#o-create').addEventListener('click', function () { hostGame(getName()); });
    $('#o-join').addEventListener('click', function () {
      var code = normalizeCode($('#o-code').value);
      if (code.length !== CODE_LEN) { showOnlineLobby(code, 'Il codice è di ' + CODE_LEN + ' caratteri.'); return; }
      joinGame(getName(), code);
    });
  }

  function lobbyError(msg, code) { showOnlineLobby(code || '', msg); }

  function newNet(role, name, code) {
    return { role: role, tx: null, code: code, myName: name, oppName: null,
      myReady: false, oppReady: false, started: false, myRematch: false, oppRematch: false, closing: false, helloSent: false };
  }

  function hostGame(name) {
    showWait('Creo la partita…', 'Connessione ai server…', null);
    loadMqtt(function (err) {
      if (err) { lobbyError('Non riesco a caricare la parte di rete del gioco (mqtt.min.js). Controlla la connessione e che il file sia nel sito.'); return; }
      var mine = newNet('host', name, makeCode());
      net = mine;
      showHostWaiting();
      mine.tx = openNet(mine.code, 'h', function (m) { if (net === mine) onNetMessage(m); }, function (s, n) { if (net === mine) onNetState(s, n); });
    });
  }

  function setNetMsg(text) { var el = $('#net-msg'); if (el) el.textContent = text; }

  function showHostWaiting() {
    var link = window.location.href.split('#')[0] + '#' + net.code;
    app.innerHTML =
      '<section class="pass"><div class="pass-box">' +
      '<h2>Partita creata</h2>' +
      '<p>Manda questo codice all\'altro giocatore:</p>' +
      '<div class="big-code" id="the-code">' + net.code + '</div>' +
      '<div class="modal-actions">' +
      '<button class="btn btn-teal" id="copy-code">Copia codice</button>' +
      '<button class="btn btn-ghost" id="copy-link">Copia link</button>' +
      '</div>' +
      '<p id="copy-msg" class="hint" style="min-height:1.4em"></p>' +
      '<div class="spinner" aria-hidden="true"></div>' +
      '<p>In attesa dell\'avversario… tieni aperta questa pagina.</p>' +
      '<p id="net-msg" class="hint">Connessione ai server…</p>' +
      '<p style="margin-top:14px"><button class="btn btn-ghost" id="wait-cancel">Annulla</button></p>' +
      '</div></section>';
    function copy(text, okMsg) {
      function done(ok) { $('#copy-msg').textContent = ok ? okMsg : 'Copia a mano: ' + text; }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
      } else { done(false); }
    }
    $('#copy-code').addEventListener('click', function () { copy(net.code, 'Codice copiato!'); });
    $('#copy-link').addEventListener('click', function () { copy(link, 'Link copiato!'); });
    $('#wait-cancel').addEventListener('click', showMenu);
  }

  function joinGame(name, code) {
    showWait('Mi collego…', 'Cerco la partita ' + esc(code) + '.', 'Annulla', showMenu);
    loadMqtt(function (err) {
      if (err) { lobbyError('Non riesco a caricare la parte di rete del gioco (mqtt.min.js). Controlla la connessione e che il file sia nel sito.', code); return; }
      var mine = newNet('guest', name, code);
      net = mine;
      mine.tx = openNet(code, 'g', function (m) { if (net === mine) onNetMessage(m); }, function (s, n) { if (net === mine) onNetState(s, n); });
    });
  }

  // Stato del trasporto (server raggiunti, collegamento riuscito, errori)
  function onNetState(s, n) {
    if (s === 'open') {
      if (!net.helloSent) { net.helloSent = true; send({ type: 'hello', name: net.myName }); }
    } else if (s === 'srv') {
      setNetMsg('Server collegati: ' + n);
    } else if (s === 'timeout') {
      var code = net.code; leaveOnline();
      lobbyError('Partita ' + code + ' non trovata: controlla il codice e che l\'altro giocatore l\'abbia già creata.', code);
    } else if (s === 'noserver') {
      var c2 = net.code, role = net.role; leaveOnline();
      lobbyError('Impossibile raggiungere i server di gioco: la rete potrebbe bloccarli. Prova con un\'altra rete (per esempio l\'hotspot del telefono).', role === 'guest' ? c2 : '');
    } else if (s === 'lost') {
      if (!net.closing) onOpponentLeft();
    }
  }

  function onOpponentLeft() {
    var wasOver = state && state.over;
    if (state) { state.busy = false; state.waitAnswer = false; }
    var m = openModal(
      '<h2>L\'avversario si è disconnesso</h2>' +
      '<p>' + (wasOver ? 'La partita era già finita.' : 'La partita è stata interrotta.') + '</p>' +
      '<div class="modal-actions"><button class="btn btn-green" id="d-menu">Torna al menu</button></div>');
    m.querySelector('#d-menu').addEventListener('click', showMenu);
    if (net) { net.closing = true; }
  }

  function resetOnlineState() {
    state = baseState('online', [newPlayer(net.myName, null, false), newPlayer(net.oppName, null, false)]);
    state.myTurn = false;
    net.myReady = false; net.oppReady = false; net.started = false;
    net.myRematch = false; net.oppRematch = false;
  }

  function pickSecretOnline() {
    var chosen = null;
    app.innerHTML =
      '<section class="pick">' +
      '<h2>Collegato con ' + esc(net.oppName) + '!</h2>' +
      '<p class="hint">Scegli il tuo personaggio segreto: ' + esc(net.oppName) + ' non lo vedrà.</p>' +
      '<div class="board pick-board" id="board"></div>' +
      '<div class="pick-actions"><button class="btn btn-green big" id="pick-ok" disabled>Conferma la scelta</button></div>' +
      '</section>';
    buildBoard($('#board'), function (id, node) {
      chosen = id;
      var prev = document.querySelector('.card.selected');
      if (prev) prev.classList.remove('selected');
      node.classList.add('selected');
      $('#pick-ok').disabled = false;
    });
    $('#pick-ok').addEventListener('click', function () {
      state.players[0].secret = chosen;
      net.myReady = true;
      send({ type: 'ready' });
      if (net.oppReady) maybeStart();
      else showWait('Personaggio scelto', 'In attesa che ' + esc(net.oppName) + ' scelga il suo…', 'Esci', showMenu);
    });
  }

  function maybeStart() {
    if (!net || net.role !== 'host' || net.started || !net.myReady || !net.oppReady) return;
    net.started = true;
    var hostFirst = Math.random() < 0.5;
    send({ type: 'start', hostFirst: hostFirst });
    beginOnlineGame(hostFirst);
  }

  function beginOnlineGame(hostFirst) {
    net.started = true;
    state.myTurn = net.role === 'host' ? hostFirst : !hostFirst;
    renderGame();
  }

  function requestRematch(btn) {
    net.myRematch = true;
    send({ type: 'rematch' });
    if (btn) { btn.disabled = true; btn.textContent = 'In attesa…'; }
    maybeRematch();
  }
  function maybeRematch() {
    if (net && net.myRematch && net.oppRematch) {
      resetOnlineState();
      closeModal();
      pickSecretOnline();
    }
  }

  function onNetMessage(m) {
    if (!m || typeof m !== 'object') return;
    switch (m.type) {
      case 'hello':
        if (net.oppName) return;
        net.oppName = String(m.name || 'Avversario').slice(0, 20);
        if (net.oppName.toLowerCase() === net.myName.toLowerCase()) {
          if (net.role === 'guest') net.myName = net.myName + ' (2)';
          else net.oppName = net.oppName + ' (2)';
        }
        resetOnlineState();
        pickSecretOnline();
        break;

      case 'ready':
        net.oppReady = true;
        maybeStart();
        break;

      case 'start':
        if (net.role === 'guest' && state && !net.started) beginOnlineGame(!!m.hostFirst);
        break;

      case 'ask': {   // l'avversario mi fa una domanda: rispondo in base al mio personaggio
        if (!state || state.over) return;
        var q = m.q | 0;
        if (q < 0 || q >= Q.length) return;
        var ans = isYes(state.players[0].secret, q);
        send({ type: 'answer', q: q, ans: ans });
        state.log.unshift({ who: 'cpu', q: q, ans: ans });
        var text = oppName() + ' chiede (sul tuo personaggio):';
        state.lastBanner = { owner: state.players[0], q: q, ans: ans, text: text };
        setBanner(q, ans, text);
        refreshUI();
        break;
      }

      case 'answer':  // risposta alla mia domanda
        if (!state || !state.waitAnswer || state.pendingQ !== (m.q | 0)) return;
        recordAnswer(m.q | 0, !!m.ans);
        break;

      case 'endturn':
        if (!state) return;
        state.myTurn = true;
        state.asked = false;
        state.guessing = false;
        refreshUI();
        break;

      case 'guess': { // l'avversario prova a indovinare
        if (!state || state.over) return;
        var id = m.id | 0;
        var mySecret = state.players[0].secret;
        var correct = id === mySecret;
        send({ type: 'guessResult', id: id, correct: correct, secret: mySecret });
        state.over = true;
        state.guessing = false;
        refreshUI();
        var g = charById(id), s = charById(mySecret);
        var mm;
        if (correct) {
          mm = openModal(
            '<h2>' + esc(oppName()) + ' ha indovinato!</h2>' +
            '<p>Il tuo personaggio segreto era <strong>' + esc(s.name) + '</strong>.</p>' +
            '<img class="mini" src="' + s.img + '" alt="">' +
            '<p>Hai perso, ma puoi chiedere la rivincita.</p>' + endButtons(), 'lose');
        } else {
          mm = openModal(
            '<h2>' + esc(oppName()) + ' ha sbagliato!</h2>' +
            '<p>Pensava che fosse <strong>' + esc(g.name) + '</strong>, ma il tuo personaggio era <strong>' + esc(s.name) + '</strong>.</p>' +
            '<img class="mini" src="' + s.img + '" alt="">' +
            '<p>Hai vinto!</p>' + endButtons(), 'win');
        }
        bindEndButtons(mm);
        break;
      }

      case 'guessResult': { // esito della mia ipotesi
        if (!state || !state.busy || state.pendingGuess !== (m.id | 0)) return;
        state.busy = false;
        state.over = true;
        refreshUI();
        var sec = charById(m.secret | 0);
        if (m.correct) {
          winModal('Hai', sec);
        } else {
          var gg = charById(m.id | 0);
          var m3 = openModal(
            '<h2>Ops, non è ' + esc(gg.name) + '</h2>' +
            '<p>Vince ' + esc(oppName()) + '!</p>' +
            '<p>Il suo personaggio segreto era <strong>' + esc(sec.name) + '</strong>.</p>' +
            '<img class="mini" src="' + sec.img + '" alt="' + esc(sec.name) + '">' + endButtons(), 'lose');
          bindEndButtons(m3);
        }
        break;
      }

      case 'rematch':
        net.oppRematch = true;
        maybeRematch();
        break;
    }
  }

  /* ---------- avvio ---------- */
  window.__guessWhoStarted = true;
  showMenu();

  // Link con codice (es. .../index.html#K7P2Q): apre direttamente "Unisciti"
  var hashCode = normalizeCode(window.location.hash);
  if (hashCode.length === CODE_LEN) showOnlineLobby(hashCode);
})();
