/**
 * @file    app.js
 *          Browser launcher for switchyard island searches on DCP, through window.dcp (dcp-client from a script tag):
 *          the same work function and host checks as bin/dcp.js (src/islands.js). scripts/pages.js bundles and minifies
 *          it into docs/, which the Pages workflow publishes.
 */
import { createSearch } from '../src/islands.js';
// The work function's source text, built and minified by scripts/pages.js.
import { WORK_SOURCE } from 'switchyard:work';

const el = (id) => document.getElementById(id);
const instances = {};
let search = null;

function log(line) {
  const pre = el('log');
  pre.textContent += `${new Date().toLocaleTimeString()}  ${line}\n`;
  pre.scrollTop = pre.scrollHeight;
}
function status(text) { el('status').textContent = text; }
function fail(error) {
  el('errorMessage').textContent = error?.message || String(error);
  el('errorBox').classList.remove('hidden');
  log(`error: ${error?.message || error}`);
}

// ---- Instances ----
function addInstance(name, raw) {
  const inst = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!Array.isArray(inst.ops) || !Array.isArray(inst.units)) throw new Error(`${name}: not a switchyard instance`);
  instances[name] = inst;
  search = null;
  renderInstances();
}

async function addFiles(files) {
  for (const f of files) {
    try {
      addInstance(f.name.replace(/\.json$/i, ''), await f.text());
      log(`loaded ${f.name}`);
    } catch (e) {
      fail(e);
    }
  }
}

el('files').addEventListener('change', (e) => addFiles(e.target.files));
const drop = el('drop');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); addFiles(e.dataTransfer.files); });
el('example').addEventListener('click', async () => {
  try {
    const name = 'whisper-encoder-375-cpus2-7-measured';
    const res = await fetch(`./examples/${name}.json`);
    if (!res.ok) throw new Error(`examples/${name}.json: HTTP ${res.status}`);
    addInstance(name, await res.text());
    log(`loaded example ${name}`);
  } catch (e) {
    fail(e);
  }
});

function ensureSearch() {
  if (!Object.keys(instances).length) throw new Error('Load at least one instance first.');
  search = createSearch(instances, options());
  renderInstances();
  return search;
}

function renderInstances() {
  const body = el('instances').querySelector('tbody');
  body.textContent = '';
  const names = Object.keys(instances);
  el('instances').classList.toggle('hidden', !names.length);
  const rows = search ? search.summary() : names.map((name) => ({ name, ops: instances[name].ops.length }));
  const ms = (name, t) => (t == null ? '-' : `${((t * instances[name].tick_us) / 1000).toFixed(2)} ms`);
  for (const r of rows) {
    const tr = document.createElement('tr');
    const vs = r.best != null && r.room ? `${(100 * (r.best / r.room - 1)).toFixed(1)}%` : '-';
    const cells = [r.name, r.ops, ms(r.name, r.baseline), ms(r.name, r.best), vs,
      r.slices != null ? `${r.slices}${r.rejected ? ` (${r.rejected} rejected)` : ''}` : '-'];
    cells.forEach((c, i) => {
      const td = document.createElement('td');
      td.textContent = c;
      if (i === 3 && r.best != null && r.best < r.baseline) td.className = 'better';
      tr.appendChild(td);
    });
    const td = document.createElement('td');
    const best = search?.state[r.name]?.best;
    if (best) {
      const b = document.createElement('button');
      b.className = 'link';
      b.textContent = 'schedule';
      b.onclick = () => save(`schedule-${r.name}.json`, best.schedule);
      td.appendChild(b);
    } else {
      const b = document.createElement('button');
      b.className = 'link';
      b.textContent = 'remove';
      b.onclick = () => { delete instances[r.name]; search = null; renderInstances(); };
      td.appendChild(b);
    }
    tr.appendChild(td);
    body.appendChild(tr);
  }
  el('download').disabled = !search || !Object.values(search.state).some((s) => s.best);
  estimate();
}

function save(name, data) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data) + '\n'], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
el('download').addEventListener('click', () => {
  for (const [name, s] of Object.entries(search.state)) if (s.best) save(`schedule-${name}.json`, s.best.schedule);
});

// ---- Search options ----
const numbers = ['seeds', 'rounds', 'seconds', 'population', 'migrate'];
function options() {
  return Object.fromEntries(numbers.map((k) => [k, Math.max(0, +el(k).value || 0)]));
}
function estimate() {
  const o = options();
  const n = Object.keys(instances).length;
  const slices = n * o.seeds * o.rounds;
  el('estimate').textContent = n
    ? `${slices} slices in ${o.rounds} round(s), ${((slices * o.seconds) / 3600).toFixed(2)} core-hours; `
      + `each round takes about ${o.seconds} s once workers pick it up.`
    : '';
}
for (const k of [...numbers, 'offer']) {
  const stored = localStorage.getItem(`switchyard:${k}`);
  if (stored !== null) el(k).value = stored;
  el(k).addEventListener('change', () => { localStorage.setItem(`switchyard:${k}`, el(k).value); search = null; renderInstances(); });
}

// ---- DCP account ----
const KEY = 'switchyard:apiKey';
const GROUPS = 'switchyard:computeGroups';
const apiKey = el('apiKey');
apiKey.value = localStorage.getItem(KEY) || '';
function apiKeyValid(show = true) {
  const v = apiKey.value.trim();
  const ok = v === '' || /^0x[0-9a-fA-F]{64}$/.test(v);
  apiKey.setAttribute('aria-invalid', String(!ok));
  el('apiKeyError').classList.toggle('hidden', ok || !show);
  return ok;
}
apiKey.addEventListener('change', () => { if (apiKeyValid()) localStorage.setItem(KEY, apiKey.value.trim()); });
apiKeyValid(false);

const groupRows = [];
function addGroupRow(joinKey = '', joinSecret = '') {
  const div = document.createElement('div');
  div.className = 'group';
  const key = Object.assign(document.createElement('input'), { type: 'text', placeholder: 'joinKey (blank = public)', value: joinKey });
  const secret = Object.assign(document.createElement('input'), { type: 'password', placeholder: 'joinSecret (optional)', value: joinSecret, autocomplete: 'off' });
  const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'link', textContent: '×', title: 'Remove' });
  const row = { div, key, secret };
  remove.onclick = () => {
    if (groupRows.length > 1) {
      groupRows.splice(groupRows.indexOf(row), 1);
      div.remove();
    } else {
      key.value = secret.value = '';
    }
    storeGroups();
  };
  key.addEventListener('change', storeGroups);
  secret.addEventListener('change', storeGroups);
  div.append(key, secret, remove);
  el('groups').appendChild(div);
  groupRows.push(row);
}
function storeGroups() {
  localStorage.setItem(GROUPS, JSON.stringify(groupRows.map((r) => ({ joinKey: r.key.value.trim(), joinSecret: r.secret.value.trim() }))));
}
function computeGroups() {
  const groups = groupRows.map((r) => ({ joinKey: r.key.value.trim(), joinSecret: r.secret.value.trim() })).filter((g) => g.joinKey);
  if (!groups.length) return [{ joinKey: 'public' }];
  return groups.map((g) => (g.joinSecret ? g : { joinKey: g.joinKey }));
}
let storedGroups = [];
try { storedGroups = JSON.parse(localStorage.getItem(GROUPS) || '[]'); } catch { /* start empty */ }
(storedGroups.length ? storedGroups : [{}]).forEach((g) => addGroupRow(g.joinKey, g.joinSecret));
el('addGroup').addEventListener('click', () => addGroupRow());
el('clear').addEventListener('click', () => {
  localStorage.removeItem(KEY);
  localStorage.removeItem(GROUPS);
  apiKey.value = '';
  groupRows.splice(0).forEach((r) => r.div.remove());
  addGroupRow();
  apiKeyValid(false);
});

// ---- Islands: one cell per slice, live from the work function's "[switchyard] {...}" console lines ----
const cells = new Map(); // "round:seed" -> {el, name, series, budget}
const SVG = 'http://www.w3.org/2000/svg';

function islandGrid(round, slices) {
  const box = el('islands');
  if (round === 0) {
    box.textContent = '';
    cells.clear();
  }
  el('islandsBox').classList.remove('hidden');
  const block = document.createElement('div');
  block.className = 'round';
  block.innerHTML = '<h3></h3>';
  block.querySelector('h3').textContent = `Round ${round + 1}${round ? ', starting from the best keys so far' : ''}`;
  const byName = new Map();
  for (const d of slices) {
    if (!byName.has(d.name)) byName.set(d.name, []);
    byName.get(d.name).push(d);
  }
  for (const [name, group] of byName) {
    const lane = document.createElement('div');
    lane.className = 'lane';
    const label = document.createElement('div');
    label.className = 'lane-name';
    label.dataset.name = name;
    label.innerHTML = '<b>-</b><span></span>';
    label.querySelector('span').textContent = name;
    const row = document.createElement('div');
    row.className = 'cells';
    for (const d of group) {
      const cell = document.createElement('div');
      cell.className = 'cell pending';
      cell.innerHTML = `<span class="seed"></span><span class="ms">-</span><svg viewBox="0 0 100 16" preserveAspectRatio="none"><polyline/></svg>`;
      cell.querySelector('.seed').textContent = `seed ${d.seed}`;
      cell.title = `${name}, seed ${d.seed}: waiting for a worker`;
      row.appendChild(cell);
      cells.set(`${round}:${d.seed}`, { el: cell, name, series: [], budget: d.seconds });
    }
    lane.append(label, row);
    block.appendChild(lane);
  }
  box.appendChild(block);
  refreshBest();
}

function ms(name, ticks) {
  return `${((ticks * instances[name].tick_us) / 1000).toFixed(2)} ms`;
}

function sparkline(c) {
  const pts = c.series;
  if (!pts.length) return;
  const lo = Math.min(...pts.map((p) => p[1]));
  const hi = Math.max(...pts.map((p) => p[1]));
  const x = (t) => Math.min(100, (100 * t) / c.budget).toFixed(2);
  const y = (m) => (hi === lo ? 8 : 1 + (14 * (m - lo)) / (hi - lo)).toFixed(2);
  const out = [];
  pts.forEach(([t, m], i) => {
    if (i) out.push(`${x(t)},${y(pts[i - 1][1])}`);
    out.push(`${x(t)},${y(m)}`);
  });
  c.el.querySelector('polyline').setAttribute('points', out.join(' '));
}

/** A progress line from slice `seed` of `round`. */
function islandProgress(round, seed, message) {
  const m = /\[switchyard\]\s+(\{.*\})/.exec(message);
  const c = cells.get(`${round}:${seed}`);
  if (!m || !c || c.el.classList.contains('done') || c.el.classList.contains('rejected')) return Boolean(m);
  const p = JSON.parse(m[1]);
  c.budget = p.b || c.budget;
  c.el.classList.remove('pending');
  c.el.classList.add('running');
  c.el.style.setProperty('--p', `${Math.min(100, (100 * p.t) / c.budget).toFixed(1)}%`);
  if (!p.f) {
    const last = c.series[c.series.length - 1];
    if (!last || last[1] !== p.m) c.series.push([p.t, p.m]);
    c.el.querySelector('.ms').textContent = ms(c.name, p.m);
    sparkline(c);
  }
  c.el.title = `${c.name}, seed ${seed}: generation ${p.g}, ${p.d} schedules in ${p.t.toFixed(0)} of ${c.budget} s`;
  return true;
}

function islandDone(result, a) {
  const c = cells.get(`${result?.round}:${result?.seed}`);
  if (!c) return;
  c.el.classList.remove('pending', 'running');
  c.el.style.setProperty('--p', '100%');
  if (!a.accepted) {
    c.el.classList.add('rejected');
    c.el.title = `${c.name}, seed ${result.seed}: rejected (${a.reason})`;
  } else {
    c.el.classList.add('done');
    c.series.push([result.seconds, a.makespan]);
    c.el.querySelector('.ms').textContent = ms(c.name, a.makespan);
    sparkline(c);
    c.el.title = `${c.name}, seed ${result.seed}: ${ms(c.name, a.makespan)} after ${result.generations} generations, `
      + `${result.decoded} schedules in ${result.seconds.toFixed(1)} s; checked here`;
  }
  refreshBest();
}

function refreshBest() {
  for (const c of cells.values()) c.el.classList.remove('best');
  if (!search) return;
  for (const [name, s] of Object.entries(search.state)) {
    if (s.best) cells.get(`${s.best.round}:${s.best.seed}`)?.el.classList.add('best');
    for (const label of el('islands').querySelectorAll('.lane-name'))
      if (label.dataset.name === name) label.querySelector('b').textContent = s.best ? ms(name, s.best.makespan) : '-';
  }
}

// ---- Running ----
async function workText() {
  return WORK_SOURCE;
}

function take(result) {
  const a = search.absorb(result);
  islandDone(result, a);
  const s = search.state[a.name];
  if (!a.accepted) log(`${a.name} seed ${result?.seed}: rejected (${a.reason})`);
  else log(`${a.name} seed ${result.seed}: ${((a.makespan * s.inst.tick_us) / 1000).toFixed(2)} ms after ${result.generations} generations${a.improved ? ' (best)' : ''}`);
  renderInstances();
}

function busy(on) {
  for (const id of ['rehearse', 'run']) el(id).disabled = on;
}

/** Rehearsal: the slices one after another in a Web Worker, the work function rebuilt from its source text. */
async function rehearse() {
  el('errorBox').classList.add('hidden');
  const s = ensureSearch();
  const text = await workText();
  const blob = new Blob(['self.progress = () => true;\n'
    + 'console.log = (...a) => postMessage({ console: a.join(" ") });\n'
    + `const work = (${text});\n`
    + 'self.onmessage = async ({ data }) => {\n'
    + '  try { postMessage({ result: await work(data.datum, data.arg) }); }\n'
    + '  catch (e) { postMessage({ error: String((e && e.stack) || e) }); }\n};\n'], { type: 'text/javascript' });
  const url = URL.createObjectURL(blob);
  const worker = new Worker(url);
  try {
    for (let round = 0; round < s.options.rounds; round++) {
      const slices = s.slices(round);
      islandGrid(round, slices);
      log(`rehearsal round ${round + 1}: ${slices.length} slices of ${s.options.seconds} s in this browser`);
      for (const [i, datum] of slices.entries()) {
        status(`rehearsing round ${round + 1}, slice ${i + 1} of ${slices.length}`);
        const reply = await new Promise((resolve, reject) => {
          worker.onmessage = ({ data }) => (data.console !== undefined ? islandProgress(round, datum.seed, data.console) : resolve(data));
          worker.onerror = (e) => reject(new Error(e.message || 'worker error'));
          worker.postMessage({ datum, arg: { ...s.arg, report: true } });
        });
        if (reply.error) throw new Error(reply.error);
        take(reply.result);
      }
    }
    status('rehearsal done');
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}

async function runOnDcp() {
  el('errorBox').classList.add('hidden');
  if (!window.dcp) throw new Error('dcp-client did not load; check access to scheduler.distributed.computer and reload.');
  if (!apiKeyValid() || !apiKey.value.trim()) throw new Error('Enter a DCP identity API key first.');
  const s = ensureSearch();
  const text = await workText();
  const { compute, identity, wallet } = window.dcp;
  await identity.set(apiKey.value.trim());
  const pay = await wallet.get();
  await wallet.add(pay);
  const offer = el('offer').value.trim();
  for (let round = 0; round < s.options.rounds; round++) {
    const slices = s.slices(round);
    islandGrid(round, slices);
    const job = compute.for(slices, text, [{ ...s.arg, report: true }]);
    job.computeGroups = computeGroups();
    job.public = {
      name: `switchyard: ${Object.keys(instances).length} instance(s), round ${round + 1} of ${s.options.rounds}`,
      description: 'Island search for heterogeneous task-graph schedules',
    };
    let done = 0;
    job.on('accepted', () => log(`job ${job.id}: ${slices.length} slices (${job.computeGroups.map((g) => g.joinKey).join(', ')})`));
    job.on('readyStateChange', (state) => status(`round ${round + 1}: ${state}`));
    job.on('error', (e) => log(`slice error: ${e.message || e}`));
    job.on('nofunds', () => log('no funds: add funds to the payment account or lower the offer'));
    job.on('console', (e) => {
      const raw = e?.message ?? e?.data ?? '';
      const message = Array.isArray(raw) ? raw.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') : String(raw);
      const slice = slices[Number(e?.sliceNumber ?? e?.sliceIndex ?? e?.slice) - 1]; // DCP slice numbers are one-based
      if (!islandProgress(round, slice?.seed, message)) log(`[worker] ${message}`);
    });
    job.on('result', (ev) => { done++; status(`round ${round + 1}: ${done} of ${slices.length} slices`); take(ev.result); });
    log(`round ${round + 1}: dispatching ${slices.length} slices`);
    await (offer ? job.exec(+offer) : job.exec());
  }
  status('done');
}

for (const [id, fn] of [['rehearse', rehearse], ['run', runOnDcp]])
  el(id).addEventListener('click', async () => {
    busy(true);
    try { await fn(); } catch (e) { fail(e); status(''); } finally { busy(false); }
  });
renderInstances();
