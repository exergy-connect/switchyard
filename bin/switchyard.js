#!/usr/bin/env node
/**
 * @file    switchyard.js
 *          switchyard solve <instance.json> [options]     search for a short schedule: on worker threads
 *                                                         (--device cpu, the default) or on a jax-js device
 *          switchyard check <instance.json> <schedule.json>
 *          switchyard baseline <instance.json>            the critical-path list schedule, on the host
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { tables } from '../src/instance.js';
import { load } from '../src/load.js';
import { check } from '../src/check.js';
import { decode, toSchedule } from '../src/decode.js';
import { horizon, makeDecoder, solve } from '../src/solver.js';

const usage = `usage:
  switchyard solve <instance.json> [--device cpu|wasm|ptx|opencl|rk3588] [--threads n] [--population 256] [--generations 1000]
                   [--seconds 300] [--seed 1] [--horizon 1.2] [--elite 0.15] [--mutants 0.15] [--rho 0.7]
                   [--noise 0.1] [--out schedule.json] [--every 10]
  switchyard check <instance.json> <schedule.json>
  switchyard baseline <instance.json> [--out schedule.json]`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    device: { type: 'string', default: 'cpu' },
    threads: { type: 'string' },
    population: { type: 'string', default: '256' },
    generations: { type: 'string', default: '1000' },
    seconds: { type: 'string', default: '300' },
    seed: { type: 'string', default: '1' },
    horizon: { type: 'string', default: '1.2' },
    elite: { type: 'string', default: '0.15' },
    mutants: { type: 'string', default: '0.15' },
    rho: { type: 'string', default: '0.7' },
    noise: { type: 'string', default: '0.1' },
    out: { type: 'string' },
    every: { type: 'string', default: '10' },
    help: { type: 'boolean' },
  },
});
const [command, file, scheduleFile] = positionals;
if (o.help || !command || !file) {
  console.log(usage);
  process.exit(o.help ? 0 : 2);
}

const inst = load(file);
const tb = tables(inst);
const ms = (ticks) => ((ticks * inst.tick_us) / 1000).toFixed(2);
const room = inst.reference?.room_predicted_ticks;
const vsRoom = (ticks) => (room ? ` (${(100 * (ticks / room - 1)).toFixed(1)}% vs room ${ms(room)} ms)` : '');

function report(result, label, out) {
  const sched = toSchedule(inst, result);
  const { makespan, errors } = check(inst, sched);
  if (errors.length) {
    console.error(`${label}: schedule fails its check:\n  ${errors.slice(0, 10).join('\n  ')}`);
    process.exit(1);
  }
  const busy = inst.units.map(() => 0);
  sched.ops.forEach((s, i) => {
    const opt = inst.ops[i].options[s.option];
    busy[opt.unit] += opt.ticks;
  });
  console.log(`${label}: ${ms(makespan)} ms, ${makespan} ticks${vsRoom(makespan)}; checked`);
  console.log('unit busy (ms): ' + inst.units.map((u, i) => `${u} ${ms(busy[i])}`).join(', '));
  if (out) {
    sched.units = inst.units;
    fs.writeFileSync(out, JSON.stringify(sched) + '\n');
    console.log(`wrote ${out}`);
  }
}

if (command === 'check') {
  if (!scheduleFile) {
    console.log(usage);
    process.exit(2);
  }
  const { makespan, errors } = check(inst, JSON.parse(fs.readFileSync(scheduleFile, 'utf8')));
  if (errors.length) {
    console.log(`${errors.length} violations:\n  ${errors.slice(0, 20).join('\n  ')}`);
    process.exit(1);
  }
  console.log(`valid: ${ms(makespan)} ms, ${makespan} ticks${vsRoom(makespan)}`);
} else if (command === 'baseline') {
  const { base } = horizon(inst, tb, 1);
  report(base, 'critical-path list schedule', o.out);
} else if (command === 'solve') {
  let decoderFor;
  if (o.device === 'cpu') {
    const { makePool } = await import('../src/pool.js');
    const threads = o.threads ? +o.threads : undefined;
    decoderFor = (H, P) => makePool(tb, H, P, threads);
  } else {
    const { loadJax } = await import('../src/jax.js');
    const jax = await loadJax(o.device);
    decoderFor = (H, P) => makeDecoder(jax, tb, H, P);
  }
  const opts = {
    population: +o.population,
    generations: +o.generations,
    seconds: +o.seconds,
    seed: +o.seed,
    horizon: +o.horizon,
    elite: +o.elite,
    mutants: +o.mutants,
    rho: +o.rho,
    noise: +o.noise,
    onGeneration: ({ gen, seconds, best, H }) => {
      if (gen % +o.every === 0)
        console.log(`gen ${gen} ${seconds.toFixed(1)} s: best ${best.failed ? `infeasible (${best.failed} unplaced)` : `${ms(best.makespan)} ms`}, horizon ${H}`);
    },
    // Keep the best schedule on disk as it improves, so a run that is cut off still leaves its result.
    onImprove: (best, H) => {
      if (!o.out || best.failed) return;
      const sched = toSchedule(inst, decode(tb, H, best.keys));
      sched.units = inst.units;
      fs.writeFileSync(o.out, JSON.stringify(sched) + '\n');
    },
  };
  console.log(`${inst.name}: ${tb.N} ops, ${tb.U} units, ${tb.B} resources, up to ${tb.K} options; ${o.device}, population ${opts.population}`);
  const r = await solve(decoderFor, inst, tb, opts);
  console.log(`${r.generations} generations in ${r.seconds.toFixed(1)} s (${((r.generations * opts.population) / r.seconds).toFixed(0)} schedules/s)`);
  report(r.base, 'critical-path list schedule');
  // The host decoder must reproduce the device's (or the workers') result for the best keys exactly.
  const again = decode(tb, r.H, r.best.keys);
  const same = again.makespan === r.best.makespan && again.failed === r.best.failed && again.sumEnd === r.best.sumEnd;
  if (!same) {
    console.error(`device and host decoders disagree: device ${r.best.makespan}/${r.best.failed}/${r.best.sumEnd}, host ${again.makespan}/${again.failed}/${again.sumEnd}`);
    process.exit(1);
  }
  if (again.failed) {
    console.error(`no feasible schedule within the horizon (${r.H} ticks); raise --horizon`);
    process.exit(1);
  }
  report(again, `best, generation ${r.best.generation} (re-decoded on the host: identical)`, o.out);
} else {
  console.log(usage);
  process.exit(2);
}
