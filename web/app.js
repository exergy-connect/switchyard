/**
 * @file    app.js
 *          Browser launcher for switchyard island searches on DCP, through window.dcp (dcp-client from a script tag):
 *          the same work function and host checks as bin/dcp.js (src/islands.js). scripts/pages.js bundles and minifies
 *          it into docs/, which the Pages workflow publishes. Also registers WebMCP tools so a browser agent can
 *          submit the same DCP job.
 */
import { createSearch } from '../src/islands.js';
// The work function's source text, built and minified by scripts/pages.js.
import { WORK_SOURCE } from 'switchyard:work';

const el = (id) => document.getElementById(id);
const instances = {};
let search = null;
let running = false;
let currentJob = null;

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
async function loadExample() {
  const name = 'whisper-encoder-375-cpus2-7-measured';
  const res = await fetch(`./examples/${name}.json`);
  if (!res.ok) throw new Error(`examples/${name}.json: HTTP ${res.status}`);
  addInstance(name, await res.text());
  log(`loaded example ${name}`);
}
el('example').addEventListener('click', async () => {
  try { await loadExample(); } catch (e) { fail(e); }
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
function addGroupRow(attachKey = '', attachSecret = '', joinKey = '', joinSecret = '') {
  const div = document.createElement('div');
  div.className = 'group';
  const key = Object.assign(document.createElement('input'), { type: 'text', placeholder: 'attachKey (blank = global)', value: attachKey });
  const secret = Object.assign(document.createElement('input'), { type: 'password', placeholder: 'attachSecret (optional)', value: attachSecret, autocomplete: 'off' });
  const join = document.createElement('div');
  join.className = 'join';
  const joinKeyInput = Object.assign(document.createElement('input'), { type: 'text', placeholder: 'joinKey (private group)', value: joinKey });
  const joinSecretInput = Object.assign(document.createElement('input'), { type: 'password', placeholder: 'joinSecret (optional)', value: joinSecret, autocomplete: 'off' });
  join.append(joinKeyInput, joinSecretInput);
  const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'link', textContent: '×', title: 'Remove' });
  const row = { div, key, secret, join: joinKeyInput, joinSecret: joinSecretInput };
  remove.onclick = () => {
    if (groupRows.length > 1) {
      groupRows.splice(groupRows.indexOf(row), 1);
      div.remove();
    } else {
      key.value = secret.value = joinKeyInput.value = joinSecretInput.value = '';
    }
    storeGroups();
  };
  for (const input of [key, secret, joinKeyInput, joinSecretInput]) input.addEventListener('change', storeGroups);
  div.append(key, secret, remove, join);
  el('groups').appendChild(div);
  groupRows.push(row);
}
function storeGroups() {
  localStorage.setItem(GROUPS, JSON.stringify(groupRows.map((r) => ({
    attachKey: r.key.value.trim(), attachSecret: r.secret.value.trim(),
    joinKey: r.join.value.trim(), joinSecret: r.joinSecret.value.trim(),
  }))));
}
function groupAttachKey(key) {
  const k = (key || '').trim();
  return !k || k === 'public' ? 'global' : k;
}
function computeGroups() {
  const groups = groupRows.map((r) => ({ attachKey: r.key.value.trim(), attachSecret: r.secret.value.trim() })).filter((g) => g.attachKey);
  if (!groups.length) return [{ attachKey: 'global' }];
  return groups.map((g) => (g.attachSecret ? { attachKey: groupAttachKey(g.attachKey), attachSecret: g.attachSecret } : { attachKey: groupAttachKey(g.attachKey) }));
}
let storedGroups = [];
try { storedGroups = JSON.parse(localStorage.getItem(GROUPS) || '[]'); } catch { /* start empty */ }
(storedGroups.length ? storedGroups : [{}]).forEach((g) => addGroupRow(
  g.attachKey || g.joinKey, g.attachSecret || g.joinSecret,
  g.attachKey ? g.joinKey : '', g.attachKey ? g.joinSecret : '',
));
el('addGroup').addEventListener('click', () => addGroupRow());
const HELP = 'switchyard:browserWorker';
el('help').checked = localStorage.getItem(HELP) === '1';
function syncHelp() {
  el('groups').classList.toggle('with-join', el('help').checked);
}
el('help').addEventListener('change', () => {
  localStorage.setItem(HELP, el('help').checked ? '1' : '0');
  syncHelp();
});
syncHelp();
el('clear').addEventListener('click', () => {
  localStorage.removeItem(KEY);
  localStorage.removeItem(GROUPS);
  localStorage.removeItem(HELP);
  apiKey.value = '';
  el('help').checked = false;
  syncHelp();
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
  for (const id of ['rehearse', 'run', 'help']) el(id).disabled = on;
}

let browserWorker = null;

function workerJoinGroups() {
  const onGlobal = computeGroups().some((g) => g.attachKey === 'global');
  const joins = [];
  for (const r of groupRows) {
    let joinKey = r.join.value.trim();
    let joinSecret = r.joinSecret.value.trim();
    const attachKey = r.key.value.trim();
    if ((!joinKey || joinKey === 'global' || joinKey === 'public') && attachKey && groupAttachKey(attachKey) !== 'global') {
      joinKey = groupAttachKey(attachKey);
      joinSecret = joinSecret || r.secret.value.trim();
    }
    if (!joinKey || joinKey === 'global' || joinKey === 'public') continue;
    joins.push(joinSecret ? { joinKey, joinSecret } : { joinKey });
  }
  return { onGlobal, joins };
}

/**
 * DCP's browser sandbox importScripts its setup, then assigns setTimeout in strict mode.
 * In this browser that assignment throws "setTimeout is not defined" even though the name
 * can be read, and the sandbox dies before any slice runs. Giving those timer names own
 * bindings first lets the same scripts finish loading.
 */
function dcpSandbox(options) {
  const origin = 'https://scheduler.distributed.computer';
  const version = '5.9.2';
  const defs = ['deny-node', 'kvin/kvin.js', 'script-load-wrapper', 'timer-classes', 'wrap-event-listeners',
    'event-loop-virtualization', 'lift-webgl', 'lift-wasm', 'lift-webgpu', 'url', 'polyfills', 'access-lists',
    'fetch-factory', 'bravojs-init', 'bravojs/bravo.js', 'bravojs-env', 'worktimes', 'pyodide-core',
    'pyodide-worktime', 'map-basic-worktime', 'calculate-capabilities', 'bootstrap'];
  const urls = defs.map((name) => `${origin}/${name.includes('/') ? name : `dcp-client/libexec/sandbox/${name}.js`}?${version}`);
  const source = 'setTimeout=setTimeout;clearTimeout=clearTimeout;setInterval=setInterval;clearInterval=clearInterval;\n'
    + `importScripts(${urls.map((u) => JSON.stringify(u)).join(',')});`;
  const blob = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }));
  const worker = new Worker(blob, options);
  setTimeout(() => URL.revokeObjectURL(blob), 0);
  return worker;
}

async function startBrowserWorker(jobId, paymentAddress) {
  if (browserWorker) {
    browserWorker.config.jobIds = [jobId];
    log(`browser worker now limited to job ${jobId}`);
    return;
  }
  const Worker = window.dcp?.worker?.DistributiveWorker;
  if (!Worker) throw new Error('dcp-client has no browser worker');
  const { onGlobal, joins } = workerJoinGroups();
  if (!onGlobal && !joins.length) {
    log('browser worker: this job is on a private group; enter that group’s join credentials to help');
    return;
  }
  const config = {
    paymentAddress,
    jobIds: [jobId],
    maxSandboxes: 1,
    cores: { cpu: 1, gpu: 0 },
    leavePublicGroup: !onGlobal,
    unmanaged: true,
  };
  if (joins.length) config.computeGroups = joins;
  browserWorker = new Worker(config, dcpSandbox);
  browserWorker.on('start', () => log(`browser worker joined for job ${jobId}`));
  browserWorker.on('fetch', (task) => {
    const n = task?.slices ? Object.keys(task.slices).length : 0;
    if (n) log(`browser worker fetched ${n} slice(s)`);
  });
  browserWorker.on('error', (e) => log(`browser worker: ${e?.message || e}`));
  browserWorker.on('warning', (e) => log(`browser worker: ${e}`));
  browserWorker.on('result', (result, _length, _job, sliceNumber) => {
    if (result instanceof Error) log(`browser worker slice ${sliceNumber}: ${result.message}`);
    else log(`browser worker submitted slice ${sliceNumber}`);
  });
  await browserWorker.start();
}

async function stopBrowserWorker() {
  const worker = browserWorker;
  browserWorker = null;
  if (!worker) return;
  try { await worker.stop(true); } catch (e) { log(`browser worker stop: ${e?.message || e}`); }
}

async function startRun(fn, { signal } = {}) {
  if (running) throw new Error('A search is already running.');
  running = true;
  busy(true);
  try { await fn(); }
  catch (e) {
    if (!signal?.aborted) { fail(e); status(''); }
    throw e;
  } finally { await stopBrowserWorker(); running = false; busy(false); currentJob = null; }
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

async function runOnDcp(signal) {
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
  const help = el('help').checked;
  const onAbort = () => { currentJob?.cancel?.('WebMCP execution cancelled'); };
  signal?.addEventListener('abort', onAbort);
  try {
    for (let round = 0; round < s.options.rounds; round++) {
      if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
      const slices = s.slices(round);
      islandGrid(round, slices);
      const job = compute.for(slices, text, [{ ...s.arg, report: true }]);
      currentJob = job;
      job.computeGroups = computeGroups();
      job.workerConsole = true;
      job.public = {
        name: `switchyard: ${Object.keys(instances).length} instance(s), round ${round + 1} of ${s.options.rounds}`,
        description: 'Island search for heterogeneous task-graph schedules',
      };
      let done = 0;
      let workerStart = Promise.resolve();
      let seenStatus = '';
      job.on('accepted', () => {
        log(`job ${job.id}: ${slices.length} slices (${job.computeGroups.map((g) => g.attachKey).join(', ')})`);
        if (help) workerStart = startBrowserWorker(job.id, String(pay.address)).catch((e) => log(`browser worker: ${e.message || e}`));
      });
      job.on('readyStateChange', (state) => status(`round ${round + 1}: ${state}`));
      job.on('status', (st) => {
        const line = `${st.computed ?? 0} computed, ${st.distributed ?? 0} out with workers, ${st.total ?? slices.length} slices`;
        if (line === seenStatus) return;
        seenStatus = line;
        log(`job ${job.id}: ${line}`);
        status(`round ${round + 1}: ${line}`);
      });
      job.on('error', (e) => log(`slice error: ${e.message || e}`));
      job.on('noprogress', (e) => log(`slice ${e?.sliceNumber ?? e?.slice ?? ''}: stopped because the worker sent no progress`));
      job.on('noProgress', (e) => log(`slice ${e?.sliceNumber ?? e?.slice ?? ''}: stopped because the worker sent no progress`));
      job.on('nofunds', () => log('no funds: add funds to the payment account or lower the offer'));
      job.on('console', (e) => {
        const raw = e?.message ?? e?.data ?? '';
        const message = Array.isArray(raw) ? raw.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') : String(raw);
        const slice = slices[Number(e?.sliceNumber ?? e?.sliceIndex ?? e?.slice) - 1]; // DCP slice numbers are one-based
        if (!islandProgress(round, slice?.seed, message)) log(`[worker] ${message}`);
      });
      job.on('result', (ev) => {
        const result = ev && Object.prototype.hasOwnProperty.call(ev, 'result') ? ev.result : ev;
        done++;
        status(`round ${round + 1}: ${done} of ${slices.length} slices`);
        take(result);
      });
      log(`round ${round + 1}: dispatching ${slices.length} slices`);
      await (offer ? job.exec(+offer) : job.exec());
      await workerStart;
    }
    status('done');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    currentJob = null;
  }
}

for (const [id, fn] of [['rehearse', rehearse], ['run', () => runOnDcp()]])
  el(id).addEventListener('click', async () => {
    try { await startRun(fn); } catch { /* fail already shown */ }
  });
renderInstances();

// ---- WebMCP: agents submit the same DCP job the page's Run button does ----
const optionMins = { seeds: 1, rounds: 1, seconds: 1, population: 8, migrate: 0 };

function asObject(value) {
  if (value == null || value === '') return {};
  if (typeof value === 'string') return JSON.parse(value);
  if (typeof value !== 'object') throw new Error('expected a JSON object');
  return value;
}

function parseInstance(raw, fallbackName) {
  const inst = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!inst || typeof inst !== 'object') throw new Error(`${fallbackName}: not a switchyard instance`);
  return [inst.name || fallbackName, inst];
}

function clearInstances() {
  for (const name of Object.keys(instances)) delete instances[name];
  search = null;
  renderInstances();
}

function applySearchOptions(input) {
  for (const k of numbers) {
    if (input[k] == null || input[k] === '') continue;
    const n = Number(input[k]);
    if (!Number.isFinite(n) || n < optionMins[k]) throw new Error(`${k} must be a number >= ${optionMins[k]}`);
    el(k).value = String(n);
    localStorage.setItem(`switchyard:${k}`, el(k).value);
  }
  if (input.offer != null && input.offer !== '') {
    const n = Number(input.offer);
    if (!Number.isFinite(n) || n < 0) throw new Error('offer must be a number >= 0');
    el('offer').value = String(n);
    localStorage.setItem('switchyard:offer', el('offer').value);
  }
  search = null;
  renderInstances();
}

async function applyJobInput(raw) {
  const input = asObject(raw);
  if (input.replace) clearInstances();
  if (input.example) await loadExample();
  if (input.instance != null) {
    const [name, inst] = parseInstance(input.instance, 'instance');
    addInstance(name, inst);
    log(`loaded ${name}`);
  }
  if (input.instances != null) {
    const map = asObject(input.instances);
    const entries = Array.isArray(map)
      ? map.map((inst, i) => parseInstance(inst, inst?.name || `instance-${i + 1}`))
      : Object.entries(map).map(([name, raw]) => {
        const inst = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!inst || typeof inst !== 'object') throw new Error(`${name}: not a switchyard instance`);
        return [name, inst];
      });
    for (const [name, inst] of entries) {
      addInstance(name, inst);
      log(`loaded ${name}`);
    }
  }
  applySearchOptions(input);
  if (typeof input.browserWorker === 'boolean') {
    el('help').checked = input.browserWorker;
    localStorage.setItem(HELP, input.browserWorker ? '1' : '0');
    syncHelp();
  }
}

function jobResults() {
  const names = Object.keys(instances);
  const rows = search ? search.summary() : names.map((name) => ({ name, ops: instances[name].ops.length }));
  return {
    running,
    status: el('status').textContent,
    error: el('errorBox').classList.contains('hidden') ? null : el('errorMessage').textContent,
    options: search ? { ...search.options } : options(),
    instances: rows.map((r) => ({
      name: r.name,
      ops: r.ops,
      baselineMs: r.baselineMs ?? null,
      bestMs: r.bestMs ?? null,
      slices: r.slices ?? 0,
      rejected: r.rejected ?? 0,
      schedule: search?.state[r.name]?.best?.schedule ?? null,
    })),
  };
}

function toolError(error) {
  return { error: error?.message || String(error) };
}

const resultSchema = {
  type: 'object',
  properties: {
    running: { type: 'boolean', description: 'Whether a search is in progress on this page.' },
    status: { type: 'string', description: 'The page status line.' },
    error: { type: ['string', 'null'], description: 'The last run error, if the page is showing one.' },
    options: { type: 'object', description: 'Search options used for the current or last search.' },
    instances: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          ops: { type: 'number' },
          baselineMs: { type: ['number', 'null'] },
          bestMs: { type: ['number', 'null'] },
          slices: { type: 'number' },
          rejected: { type: 'number' },
          schedule: { type: ['object', 'null'], description: 'Best checked schedule for this instance, if one has been kept.' },
        },
      },
    },
  },
};

const errorSchema = {
  type: 'object',
  properties: { error: { type: 'string', description: 'Why the tool could not complete.' } },
  required: ['error'],
};

const webmcpTools = [
  {
    name: 'submit_dcp_job',
    title: 'Submit DCP scheduling job',
    description: 'Submit a switchyard island search to DCP from this page. Uses the DCP identity API key and compute groups already entered here. Pass an instance, load the Whisper encoder example, or run instances already on the page. Set browserWorker to also compute slices in this browser. Waits until every round finishes and returns the checked schedules.',
    inputSchema: {
      type: 'object',
      properties: {
        instance: { type: 'object', description: 'One switchyard instance JSON object to load before the job.' },
        instances: { description: 'Several instances, as a name-to-instance object or an array of instance objects.' },
        example: { type: 'boolean', description: 'Load the Whisper encoder example instance before the job.' },
        replace: { type: 'boolean', description: 'Drop instances already on the page before loading new ones.' },
        seeds: { type: 'integer', minimum: 1, description: 'Islands per instance.' },
        rounds: { type: 'integer', minimum: 1, description: 'Search rounds.' },
        seconds: { type: 'number', minimum: 1, description: 'Time budget of each DCP slice.' },
        population: { type: 'integer', minimum: 8, description: 'BRKGA population.' },
        migrate: { type: 'integer', minimum: 0, description: 'Best key sets carried into the next round.' },
        offer: { type: 'number', minimum: 0, description: 'DCC offered per slice. Omit to use the page value, or the market if that is blank.' },
        browserWorker: { type: 'boolean', description: 'Also join this browser as a DCP worker for the job. Omit to use the page checkbox.' },
      },
    },
    outputSchema: { anyOf: [resultSchema, errorSchema] },
    annotations: { readOnlyHint: false, consequentialHint: true, untrustedContentHint: false },
    async execute(input, { signal } = {}) {
      try {
        await applyJobInput(input);
        if (!Object.keys(instances).length) {
          const message = 'Load at least one instance, pass instance JSON, or set example to true.';
          fail(new Error(message));
          return { error: message };
        }
        await startRun(() => runOnDcp(signal), { signal });
        return jobResults();
      } catch (e) {
        if (signal?.aborted) throw e;
        if (el('errorBox').classList.contains('hidden')) fail(e);
        return toolError(e);
      }
    },
  },
  {
    name: 'get_dcp_results',
    title: 'Get DCP search results',
    description: 'Read the instances, search status, and any checked schedules currently on this page.',
    inputSchema: { type: 'object', properties: {} },
    outputSchema: resultSchema,
    annotations: { readOnlyHint: true },
    execute() { return jobResults(); },
  },
];

async function registerWebMcp() {
  if (window.toolManager?.registerTool) {
    await Promise.all(webmcpTools.map((tool) => window.toolManager.registerTool({
      name: tool.name,
      execute: tool.execute,
      naturalLanguageProperties: {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        annotations: tool.annotations,
      },
    })));
    log('WebMCP tools registered');
    return;
  }
  const ctx = document.modelContext;
  if (!ctx?.registerTool) return;
  await Promise.all(webmcpTools.map((tool) => ctx.registerTool({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
    execute: tool.execute,
  })));
  log('WebMCP tools registered');
}

const webmcpReady = registerWebMcp().catch((e) => log(`WebMCP: ${e.message || e}`));
window.toolManager?.waitForToolsUntil?.(webmcpReady);
document.modelContext?.waitForToolsUntil?.(webmcpReady);
