/* ==========================================================================
   1. HELPERS & STATE
   ========================================================================== */

const $ = s => document.querySelector(s);
const TAGS = { start:'Ready to dive', play:'Dive in progress', reveal:'Dive in progress', end:'Dive complete' };
const show = n => { ['start','play','reveal','end'].forEach(s => $('#'+s).hidden = s !== n); $('#tag').textContent = TAGS[n]; scrollTo(0, 0); };
let game, state, SECONDS = 20, timerId, deadline, expired = false, log = [];

/* ==========================================================================
   2. TIER INFO (names, icons, colors, descriptions)
   ========================================================================== */

const TIER = {
  deep_cut:   { n:'Deep cut',   i:'🐙', c:'#ffd166', note:'Rare, but a real answer. Top marks.' },
  squid:      { n:'Squid',      i:'🦑', c:'#ff4f81', note:'Uncommon and clever.' },
  fish:       { n:'Fish',       i:'🐟', c:'#4ade80', note:'Known, but not the first thing people say.' },
  krill:      { n:'Krill',      i:'🦐', c:'#3fd0e6', note:'A popular pick.' },
  plankton:   { n:'Plankton',   i:'🫧', c:'#8fa6bf', note:'The obvious answer. Everyone goes here first.' },
  too_clever: { n:'Too clever', i:'🪼', c:'#a78bfa', note:'So obscure or jokey it barely counts as an answer.' },
};
const MUTED = '#7f98b3';

/* ==========================================================================
   3. BACKGROUND BUBBLES
   ========================================================================== */


for (let i = 0; i < 12; i++) {
  const b = document.createElement('span'), s = 6 + Math.random() * 16;
  b.className = 'bub';
  b.style.cssText = `left:${Math.random()*100}%;width:${s}px;height:${s}px;animation-duration:${9+Math.random()*14}s;animation-delay:${-Math.random()*20}s`;
  document.body.append(b);
}

/* ==========================================================================
   4. SERVER COMMUNICATION & LEADERBOARD
   ========================================================================== */

async function api(path, body) {
  const r = await fetch('/api/' + path, body ? { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) } : undefined);
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || 'Something went wrong. Try again.');
  return d;
}
function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

async function board(list) {
  const rows = await api('leaderboard');
  list.replaceChildren(...rows.map(r => { const li = el('li'); li.append(el('span','nm',r.player), el('span','sc',r.total)); return li; }));
  if (!rows.length) list.replaceChildren(el('li','', 'No dives logged yet. Be the first.'));
}

/* ==========================================================================
   5. QUESTION SCREEN & OXYGEN TIMER
   ========================================================================== */


function ask(round, q) {
  $('#round').textContent = `Prompt ${round}/${game.rounds}`;
  $('#cat').textContent = q.category || '';
  $('#q').textContent = q.text;
  $('#ans').value = ''; $('#err1').textContent = '';
  expired = false;
  show('play'); $('#ans').focus();
  api(`game/${game.id}/begin`, {}).catch(() => {});   // the server's clock starts when the question is visible
  startTimer();
}
function startTimer() {
  clearInterval(timerId);
  deadline = Date.now() + SECONDS * 1000;
  tick(); timerId = setInterval(tick, 100);
}
function tick() {
  const left = Math.max(0, deadline - Date.now());
  $('#clock').textContent = Math.ceil(left / 1000) + 's';
  $('#fill').style.width = (left / (SECONDS * 1000)) * 100 + '%';
  $('#timer').classList.toggle('low', left <= 5000);
  if (left === 0) { clearInterval(timerId); expired = true; submit(true); }   // out of oxygen: skip
}

/* ==========================================================================
   6. RESULTS SCREEN (score + tier ladder)
   ========================================================================== */


function ladder(r) {
  $('#bars').replaceChildren(...r.ladder.map(row => {
    const t = TIER[row.tier], d = el('div', 'tier' + (row.tier === r.tier ? ' mine' : ''));
    d.style.setProperty('--tc', t.c);
    const names = row.tier === r.tier ? [`${r.label} (you)`, ...row.examples] : row.examples;
    const txt = el('div'); txt.append(el('b', '', t.n), el('small', '', names.join(', ') || 'no answers yet'));
    d.append(el('span','ic',t.i), el('span','pt',`${row.points} pts`), txt);
    return d;
  }));
}
function reveal(r) {
  const t = r.valid ? TIER[r.tier] : null;
  $('#reveal').style.setProperty('--tc', t ? t.c : MUTED);
  $('#pts').textContent = '+' + r.points;
  $('#tname').textContent = t ? `${t.i} ${t.n}` : 'No score';
  $('#depth').textContent = `-${(r.points * 10).toLocaleString()}m`;
  if (t) {
    $('#msg').textContent = t.note + (r.others > 0 ? ` ${r.others} other player${r.others > 1 ? 's' : ''} said this too.` : '');
    ladder(r);
  } else {
    $('#msg').textContent = r.skipped ? 'Out of oxygen! Question skipped, 0 points.' : `That didn’t count${r.reason ? ': ' + r.reason : '. Stay on topic to score.'}`;
    $('#bars').replaceChildren();
  }
  $('#next').textContent = state.done ? 'See final depth' : 'Next prompt';
}

/* ==========================================================================
   7. FINAL SCREEN (count-up, dive log)
   ========================================================================== */


function countUp(node, to) {
  const t0 = performance.now();
  (function f(t) { const p = Math.min(1, (t - t0) / 900); node.textContent = Math.round(to * (1 - (1 - p) ** 3)); if (p < 1) requestAnimationFrame(f); })(t0);
}
function diveLog() {
  $('#sea').replaceChildren(...log.map((e, i) => {
    const t = TIER[e.tier], y = 4 + e.points * 0.84;      // % down the water column
    const c = el('div', 'col'); c.style.cssText = `left:${i*100/log.length}%;width:${100/log.length}%;--tc:${t ? t.c : MUTED}`;
    const ln = el('div', 'ln'); ln.style.height = y + '%';
    const ic = el('div', 'ic', t ? t.i : '✕'); ic.style.top = y + '%';
    const p = el('div', 'p', e.points); p.style.top = y + '%';
    c.append(ln, ic, p, el('div', 'n', i + 1));
    return c;
  }));
}
function finish() {
  show('end');
  countUp($('#final'), state.total);
  $('#depth2').textContent = `-${(state.total * 10).toLocaleString()}m`;
  diveLog(); board($('#lb1'));
}

/* ==========================================================================
   8. BUTTONS & KEYBOARD
   ========================================================================== */


$('#go').onclick = async () => {
  $('#go').disabled = true; $('#err0').textContent = '';
  try {
    game = await api('game', { name: $('#name').value });
    SECONDS = game.seconds || 20; log = [];
    ask(1, game.question);
  } catch (e) { $('#err0').textContent = e.message; }
  $('#go').disabled = false;
};
async function submit(timedOut = false) {
  if ($('#send').disabled) return;
  if (!timedOut && !$('#ans').value.trim()) { $('#err1').textContent = 'Type an answer first.'; return; }
  const remaining = Math.max(0, deadline - Date.now());   // time left, so the clock can resume after a rejected answer
  clearInterval(timerId);
  $('#send').disabled = true; $('#send').textContent = 'Checking…'; $('#err1').textContent = '';
  try {
    state = await api(`game/${game.id}/answer`, timedOut ? { timedOut: true } : { answer: $('#ans').value });

    // Answer rejected but tries remain: resume the clock where it stopped and let them retype
    if (state.retry) {
      deadline = Date.now() + remaining;
      timerId = setInterval(tick, 100);
      $('#err1').textContent = `Not valid: ${state.reason} ${state.triesLeft} ${state.triesLeft > 1 ? 'tries' : 'try'} left.`;
      $('#ans').focus(); $('#ans').select();
      $('#send').disabled = false; $('#send').textContent = 'Lock in';
      return;
    }
    const r = state.result;
    log.push(r.valid ? { tier: r.tier, points: r.points } : { tier: null, points: 0 });
    reveal(r); show('reveal');
  } catch (e) { $('#err1').textContent = e.message; }
  $('#send').disabled = false; $('#send').textContent = 'Lock in';
}
$('#send').onclick = () => submit(expired);
$('#ans').addEventListener('keydown', e => e.key === 'Enter' && $('#send').click());
$('#name').addEventListener('keydown', e => e.key === 'Enter' && $('#go').click());
$('#next').onclick = () => state.done ? finish() : ask(state.round, state.next);
$('#again').onclick = () => { show('start'); board($('#lb0')); };
$('#copy').onclick = async () => {
  const text = `Off the grid ▸ ${state.total} pts (-${(state.total * 10).toLocaleString()}m)\n` + log.map(e => (TIER[e.tier] || { i:'✕' }).i).join('');
  try { await navigator.clipboard.writeText(text); $('#copy').textContent = 'Copied!'; } catch { $('#copy').textContent = 'Copy failed'; }
  setTimeout(() => $('#copy').textContent = 'Copy result', 1800);
};
board($('#lb0'));