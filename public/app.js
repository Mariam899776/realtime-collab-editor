import { Doc } from '/shared/crdt.mjs';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const docId = params.get('doc') || 'welcome';
const siteId = Math.random().toString(36).slice(2, 8);

const NAMES = ['Blue Fox', 'Silver Owl', 'Green Kite', 'Amber Cat', 'Violet Wren', 'Copper Bee', 'Indigo Moth'];
const name = params.get('name') || `${NAMES[Math.floor(Math.random() * NAMES.length)]} ${siteId.slice(0, 2)}`;

const doc = new Doc(siteId);
const editor = $('editor');

let socket = null;
let currentPeerId = null;
let connected = false;
let serverHash = null;
let peers = [];
let sentOps = 0;
const outbox = [];        // edits made while offline, sent on reconnect
const myOps = [];         // everything I ever wrote, replayed on reconnect
let hashTimer = null;
const firstSeen = new Map();   // peerId -> when I first saw them
const HASH_GRACE_MS = 5000;
let cursorTimer = null;

function colorFor(id) {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 70% 45%)`;
}

function send(msg) {
  if (connected && socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

function setStatus(state, text) {
  const el = $('status');
  el.dataset.state = state;
  el.textContent = text;
}

// ---- networking -----------------------------------------------------------

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  socket = new WebSocket(`${proto}://${location.host}/api/ws`);
  setStatus('connecting', 'connecting');

  socket.onopen = () => {
    connected = true;
    setStatus('live', 'live');
    send({ t: 'join', doc: docId, name });
    // Whatever I typed while offline goes out now. The server drops duplicates,
    // so sending something twice is harmless.
    // Replay my own operations. The server drops the ones it already has, and if
    // the room was reset (a redeploy, a cold start), this puts my text back
    // without me having to notice anything happened.
    for (const op of myOps) send({ t: 'op', op });
    outbox.length = 0;
    reportHash();
    reportCursor();
  };

  socket.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handle(msg);
  };

  socket.onclose = () => {
    connected = false;
    setStatus('offline', 'offline, still typing');
    setTimeout(connect, 1000);
  };

  socket.onerror = () => socket.close();
}

function handle(msg) {
  if (msg.t === 'welcome') {
    currentPeerId = msg.peerId;
    doc.integrateAll(msg.ops || []);
    peers = msg.peers || [];
    pullEditorFromDoc(true);
    render();
    reportHash();
    return;
  }
  if (msg.t === 'op') {
    doc.integrate(msg.op);
    pullEditorFromDoc(false);
    render();
    scheduleHash();
    return;
  }
  if (msg.t === 'cursor') {
    const peer = peers.find((p) => p.id === msg.from);
    if (peer) {
      peer.pos = msg.pos;
      render();
    }
    return;
  }
  if (msg.t === 'state') {
    serverHash = msg.serverHash;
    peers = msg.peers || [];
    render();
  }
}

function scheduleHash() {
  if (hashTimer) return;
  hashTimer = setTimeout(() => {
    hashTimer = null;
    reportHash();
  }, 120);
}

function reportHash() {
  send({ t: 'hash', h: doc.hash() });
}

function reportCursor() {
  send({ t: 'cursor', pos: editor.selectionStart });
}

// ---- editing --------------------------------------------------------------

// The textarea is just a view. On every input I compare what it shows now with
// what my replica had a moment ago and turn the difference into insert/delete
// operations, which is what lets paste, backspace and multi-character deletes
// all travel as normal operations.
// Why a diff instead of listening to keydown: one paste, one backspace over a
// selection, or one undo changes several characters at once. Diffing the text
// before and after turns all of those into ordinary inserts and deletes.
function pushLocalChange(nextText) {
  const before = doc.text;
  if (nextText === before) return;

  let start = 0;
  const maxStart = Math.min(before.length, nextText.length);
  while (start < maxStart && before[start] === nextText[start]) start += 1;

  let endBefore = before.length;
  let endNext = nextText.length;
  while (endBefore > start && endNext > start && before[endBefore - 1] === nextText[endNext - 1]) {
    endBefore -= 1;
    endNext -= 1;
  }

  for (let i = endBefore - 1; i >= start; i -= 1) {
    const op = doc.delete(i);
    if (op) emit(op);
  }
  const inserted = nextText.slice(start, endNext);
  for (let i = 0; i < inserted.length; i += 1) {
    emit(doc.insert(start + i, inserted[i]));
  }
}

function emit(op) {
  sentOps += 1;
  myOps.push(op);
  if (!send({ t: 'op', op })) outbox.push(op);
}

editor.addEventListener('input', () => {
  pushLocalChange(editor.value);
  render();
  scheduleHash();
});

for (const type of ['keyup', 'click', 'select']) {
  editor.addEventListener(type, () => {
    if (cursorTimer) return;
    cursorTimer = setTimeout(() => {
      cursorTimer = null;
      reportCursor();
    }, 150);
  });
}

// Remote operations change the text under the caret. Replacing the value is
// unavoidable, so the caret is put back where the person left it.
function pullEditorFromDoc(force) {
  if (!force && document.activeElement === editor) {
    // keep the local textarea as is; it already matches doc.text after an echo
    if (editor.value === doc.text) return;
  }
  if (editor.value === doc.text) return;
  const caret = editor.selectionStart;
  editor.value = doc.text;
  const at = Math.min(caret, editor.value.length);
  editor.setSelectionRange(at, at);
}

// ---- rendering ------------------------------------------------------------

function render() {
  $('doc-name').textContent = docId;
  $('ops').textContent = sentOps;
  $('chars').textContent = doc.length;
  $('my-hash').textContent = doc.hash();
  $('server-hash').textContent = serverHash || '—';

  const mine = doc.hash();
  const now = Date.now();
  for (const peer of peers) if (!firstSeen.has(peer.id)) firstSeen.set(peer.id, now);
  // A peer that has not reported a hash after a few seconds is a tab that closed
  // or never finished loading. Waiting on it would leave the badge stuck on
  // "syncing" while the people actually here agree.
  const counted = peers.filter((p) => {
    if (p.id === myPeerId()) return false;
    if (p.hash) return true;
    return now - (firstSeen.get(p.id) || now) < HASH_GRACE_MS;
  });
  const others = counted;
  const everyoneHasReported = others.every((p) => p.hash);
  const agree = serverHash && mine === serverHash && others.every((p) => p.hash === serverHash);
  const box = $('agree');
  if (agree) {
    box.dataset.state = 'agree';
    box.textContent = `all ${peers.length} replicas agree`;
  } else if (serverHash && mine === serverHash && !everyoneHasReported) {
    box.dataset.state = 'waiting';
    box.textContent = 'waiting for the other tab to report';
  } else if (!serverHash) {
    box.dataset.state = 'waiting';
    box.textContent = 'waiting for the server';
  } else {
    box.dataset.state = 'waiting';
    box.textContent = 'syncing…';
  }

  $('people').innerHTML = peers
    .map((p) => `<span class="pill"><i style="background:${colorFor(p.id)}"></i>${escapeHtml(p.name)}</span>`)
    .join('');

  $('peer-list').innerHTML = peers
    .map((p) => {
      const where = describePosition(p.pos);
      const isMe = p.id === myPeerId();
      return `<li><i style="background:${colorFor(p.id)}"></i>${escapeHtml(p.name)}${
        isMe ? '<span class="you">you</span>' : ''
      }<span class="where">${where}</span></li>`;
    })
    .join('');
}

function describePosition(pos) {
  if (pos === null || pos === undefined) return '—';
  const text = doc.text.slice(0, pos);
  const line = text.split('\n').length;
  const col = pos - (text.lastIndexOf('\n') + 1) + 1;
  return `line ${line}, col ${col}`;
}

function myPeerId() {
  return currentPeerId;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

setStatus('connecting', 'connecting');
render();
connect();
