#!/usr/bin/env node
/**
 * @file    dcp.js
 *          Solve instances on DCP (https://dcp.dev) as islands: every (instance, seed) is one slice that runs the BRKGA
 *          on one core for --seconds; --rounds start later islands from the best keys so far. The host re-decodes and
 *          checks every returned schedule and writes the best per instance to <out>/schedule-<name>.json.
 *
 *          switchyard-dcp <instance.json>... [--out dir] [--seeds 8] [--rounds 2] [--seconds 120] [--population 256]
 *                         [--migrate 3] [--offer <DCC per slice>] [--simulate]
 *
 *          --simulate runs every slice here, one after another, the way a DCP sandbox runs it: the work function is
 *          rebuilt from its source text with only progress() in scope, and data, arguments and results pass through
 *          JSON. Nothing goes to DCP.
 *
 *          Credentials, from the environment or the repository's .env (never printed): DCP_API_KEY (the identity
 *          that owns the job), DCP_GROUP=<attachKey>:<attachSecret> (a compute group; unset = the global group). The
 *          bank account that pays is dcp-client's default keystore (~/.dcp/default.keystore).
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { load } from '../src/load.js';
import { WORK_FILES, createSearch, defaults, workSource } from '../src/islands.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const usage = `usage: switchyard-dcp <instance.json>... [--out dir] [--seeds ${defaults.seeds}] [--rounds ${defaults.rounds}]
                      [--seconds ${defaults.seconds}] [--population ${defaults.population}] [--migrate ${defaults.migrate}]
                      [--offer DCC] [--simulate]`;
const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string', default: 'dcp-schedules' },
    seeds: { type: 'string', default: String(defaults.seeds) },
    rounds: { type: 'string', default: String(defaults.rounds) },
    seconds: { type: 'string', default: String(defaults.seconds) },
    population: { type: 'string', default: String(defaults.population) },
    migrate: { type: 'string', default: String(defaults.migrate) },
    offer: { type: 'string' },
    simulate: { type: 'boolean' },
    help: { type: 'boolean' },
  },
});
if (o.help || !positionals.length) {
  console.log(usage);
  process.exit(o.help ? 0 : 2);
}

const instances = Object.fromEntries(positionals.map((f) => [path.basename(f, '.json'), load(f)]));
const search = createSearch(instances, {
  seeds: +o.seeds, rounds: +o.rounds, seconds: +o.seconds, population: +o.population, migrate: +o.migrate,
});
const source = workSource(Object.fromEntries(WORK_FILES.map((f) => [f, fs.readFileSync(path.join(root, 'src', f), 'utf8')])));
fs.mkdirSync(o.out, { recursive: true });

function take(result) {
  const a = search.absorb(result);
  const s = search.state[a.name];
  const ms = (t) => ((t * s.inst.tick_us) / 1000).toFixed(2);
  if (!a.accepted) return console.log(`${a.name} seed ${result?.seed}: rejected (${a.reason})`);
  console.log(`${a.name} seed ${result.seed}: ${ms(a.makespan)} ms after ${result.generations} generations, ${result.decoded} schedules in ${result.seconds.toFixed(1)} s${a.improved ? ' (best)' : ''}`);
  if (a.improved) fs.writeFileSync(path.join(o.out, `schedule-${a.name}.json`), JSON.stringify(s.best.schedule) + '\n');
}

async function simulate(slices) {
  const work = new Function('progress', 'require', 'process', 'module', 'exports', `return (${source});`)(
    () => true, undefined, undefined, undefined, undefined);
  const arg = JSON.parse(JSON.stringify(search.arg));
  for (const datum of slices) take(JSON.parse(JSON.stringify(await work(JSON.parse(JSON.stringify(datum)), arg))));
}

let dcp;
async function onDcp(slices, round) {
  if (!dcp) {
    const envFile = path.join(root, '.env');
    if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
    const require = createRequire(import.meta.url);
    await require('dcp-client').init();
    if (process.env.DCP_API_KEY) await require('dcp/identity').set(process.env.DCP_API_KEY);
    dcp = { compute: require('dcp/compute') };
  }
  const job = dcp.compute.for(slices, source, [search.arg]);
  const [attachKey, attachSecret] = (process.env.DCP_GROUP || '').split(':');
  if (attachKey) {
    const key = attachKey === 'public' ? 'global' : attachKey;
    job.computeGroups = [attachSecret ? { attachKey: key, attachSecret } : { attachKey: key }];
  }
  job.public.name = `switchyard: ${Object.keys(instances).length} instance(s), round ${round + 1}`;
  job.on('accepted', () => console.log(`job ${job.id}: ${slices.length} slices`));
  job.workerConsole = true;
  job.on('error', (e) => console.log('[slice error]', e.message || e));
  job.on('console', (e) => console.log('[worker]', e.message));
  job.on('status', (st) => console.log(`job ${job.id}: ${st.computed ?? 0} computed, ${st.distributed ?? 0} distributed, ${st.total ?? slices.length} total`));
  job.on('result', (ev) => take(ev && Object.prototype.hasOwnProperty.call(ev, 'result') ? ev.result : ev));
  await (o.offer ? job.exec(+o.offer) : job.exec());
}

const started = Date.now();
for (let round = 0; round < search.options.rounds; round++) {
  const slices = search.slices(round);
  console.log(`round ${round + 1}: ${slices.length} slices of ${search.options.seconds} s${o.simulate ? ', simulated here' : ''}`);
  await (o.simulate ? simulate(slices) : onDcp(slices, round));
}
console.log(`\n${((Date.now() - started) / 1000).toFixed(0)} s; best per instance (written to ${o.out}/):`);
for (const s of search.summary()) {
  const vs = s.room ? `, ${(100 * (s.best / s.room - 1)).toFixed(1)}% vs room` : '';
  console.log(`  ${s.name}: ${s.bestMs?.toFixed(2) ?? '-'} ms (critical path ${s.baselineMs.toFixed(2)} ms${vs}), ${s.slices} slices, ${s.rejected} rejected`);
}
process.exit(0);
