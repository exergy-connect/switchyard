/**
 * @file    islands.js
 *          Island search on DCP (or any pool of single-threaded workers), shared by bin/dcp.js and web/app.js.
 *
 * A slice is one island: one instance, one seed, the BRKGA of solver.js on the plain decoder of decode.js for a fixed
 * time. It returns its best keys. The host re-decodes those keys itself and checks the schedule (check.js) before
 * keeping it, so a wrong or dishonest worker can only waste its slice. Rounds after the first start each island from
 * the best keys found so far for its instance (migration).
 *
 * The work function is one self-contained source text: instance.js, decode.js and solver.js with their import and
 * export lines removed, inside a function. It needs no job.requires modules, so the same text runs from Node and from a
 * browser. With arg.report set, each island prints "[switchyard] {t, b, g, m, f, d}" (seconds, budget, generation,
 * best makespan, unplaced operations, schedules decoded) at most every 0.5 s when it improves and every 3 s otherwise;
 * the page reads these from the job's console events. Browser-safe: no Node imports here.
 */
import { tables, validate } from './instance.js';
import { check } from './check.js';
import { decode, toSchedule } from './decode.js';
import { horizon } from './solver.js';

/** Files the work function is built from, in dependency order. */
export const WORK_FILES = ['instance.js', 'decode.js', 'solver.js'];

const body = `
  // Sandboxes may lack performance; solver.js only needs now().
  const performance = globalThis.performance || { now: () => Date.now() };
  const inst = arg.instances[datum.name];
  const tb = tables(inst);
  const budget = datum.seconds;
  let last = 0;
  let sent = 0;
  const tick = (fraction) => {
    const t = Date.now();
    if (t - last < 1000) return;
    last = t;
    // DCP requires each progress value to be higher than the one before it. Hold the last step for the return.
    const value = Math.min(0.999999, Math.max(0, fraction));
    if (!(value > sent)) return;
    sent = value;
    progress(value);
  };
  progress(0);
  const started = Date.now();
  const elapsed = () => (Date.now() - started) / 1000 / budget;
  let decoded = 0;
  // Live progress for the launcher page (arg.report): one tagged console line now and then, as ffmpeg-dcp does.
  let reported = 0;
  let reportedBest = -1;
  const report = (gen, seconds, best) => {
    if (!arg.report) return;
    const t = Date.now();
    const improved = best.makespan !== reportedBest;
    if (t - reported < (improved ? 500 : 3000)) return;
    reported = t;
    reportedBest = best.makespan;
    console.log('[switchyard] ' + JSON.stringify({ t: +seconds.toFixed(2), b: budget, g: gen, m: best.makespan, f: best.failed, d: decoded }));
  };
  const decoderFor = (H, P) => ({
    async run(keys) {
      const N = tb.N;
      const makespan = new Int32Array(P), sumEnd = new Int32Array(P), failed = new Int32Array(P);
      for (let p = 0; p < P; p++) {
        const r = decode(tb, H, keys.subarray(p * N, (p + 1) * N));
        makespan[p] = r.makespan; sumEnd[p] = r.sumEnd; failed[p] = r.failed;
        decoded++;
        if ((p & 15) === 15) tick(elapsed());
      }
      return { makespan, sumEnd, failed };
    },
    dispose() {},
  });
  const r = await solve(decoderFor, inst, tb, {
    population: datum.population,
    generations: datum.generations,
    seconds: budget,
    seed: datum.seed,
    horizon: datum.horizon,
    elite: datum.elite,
    mutants: datum.mutants,
    rho: datum.rho,
    noise: datum.noise,
    initial: datum.initial,
    onGeneration: ({ gen, seconds, best }) => {
      tick(seconds / budget);
      report(gen, seconds, best);
    },
  });
  if (sent < 1) progress(1);
  return {
    name: datum.name,
    round: datum.round,
    seed: datum.seed,
    keys: Array.from(r.best.keys),
    makespan: r.best.makespan,
    failed: r.best.failed,
    sumEnd: r.best.sumEnd,
    generation: r.best.generation,
    generations: r.generations,
    seconds: r.seconds,
    decoded,
  };
`;

/** The work function's source text, from the texts of WORK_FILES ({file: text}). */
export function workSource(texts) {
  const code = WORK_FILES.map((f) => {
    if (typeof texts[f] !== 'string') throw new Error(`workSource: missing ${f}`);
    return `  // ---- ${f}\n` + texts[f]
      .split('\n')
      .filter((line) => !/^import\s.*;\s*$/.test(line))
      .map((line) => line.replace(/^export\s+/, ''))
      .join('\n');
  }).join('\n');
  return `async function switchyardIsland(datum, arg) {\n${code}\n${body}}`;
}

/** What workers need of an instance: no names or labels. */
export function compact(inst) {
  return {
    tick_us: inst.tick_us,
    units: inst.units,
    resources: inst.resources,
    ops: inst.ops.map((op) => ({ after: op.after, options: op.options.map(({ unit, ticks, demand }) => ({ unit, ticks, demand })) })),
  };
}

export const defaults = { seeds: 8, rounds: 2, seconds: 120, population: 256, generations: 1000000, horizon: 1.2,
  elite: 0.15, mutants: 0.15, rho: 0.7, noise: 0.1, migrate: 3 };

/**
 * Host-side state of a search over named instances ({name: instance}). Each instance is validated and its tables and
 * horizon computed once, on the host.
 */
export function createSearch(instances, options = {}) {
  const o = { ...defaults, ...options };
  const entries = Object.entries(instances).map(([name, raw]) => {
    const inst = validate(raw);
    const tb = tables(inst);
    const { H, base } = horizon(inst, tb, o.horizon);
    return [name, { inst, tb, H, base, best: null, found: [], slices: 0, rejected: 0 }];
  });
  const state = Object.fromEntries(entries);
  const arg = { instances: Object.fromEntries(entries.map(([name, s]) => [name, compact(s.inst)])) };

  /** Slices of round `round` (0-based): seeds × instances; later rounds start from the best keys found so far. */
  function slices(round) {
    const out = [];
    for (const [name, s] of Object.entries(state)) {
      const initial = round ? s.found.slice(0, o.migrate).map((f) => f.keys) : undefined;
      for (let i = 0; i < o.seeds; i++)
        out.push({ name, round, seed: 1 + round * o.seeds + i, seconds: o.seconds, population: o.population,
          generations: o.generations, horizon: o.horizon, elite: o.elite, mutants: o.mutants, rho: o.rho,
          noise: o.noise, initial });
    }
    return out;
  }

  /**
   * Take one slice's result: re-decode its keys on the host and check the schedule. Returns {name, accepted,
   * improved, makespan, reason}.
   */
  function absorb(result) {
    const s = state[result?.name];
    if (!s) return { name: result?.name, accepted: false, reason: 'unknown instance' };
    s.slices++;
    const keys = Float32Array.from(result.keys || []);
    if (keys.length !== s.tb.N) {
      s.rejected++;
      return { name: result.name, accepted: false, reason: `${keys.length} keys for ${s.tb.N} ops` };
    }
    const r = decode(s.tb, s.H, keys);
    if (r.makespan !== result.makespan || r.failed !== result.failed || r.sumEnd !== result.sumEnd) {
      s.rejected++;
      return { name: result.name, accepted: false, reason: `worker reported ${result.makespan}/${result.failed}/${result.sumEnd}, host decodes ${r.makespan}/${r.failed}/${r.sumEnd}` };
    }
    if (r.failed) return { name: result.name, accepted: false, reason: 'infeasible within the horizon' };
    const schedule = toSchedule(s.inst, r);
    const { errors } = check(s.inst, schedule);
    if (errors.length) {
      s.rejected++;
      return { name: result.name, accepted: false, reason: errors[0] };
    }
    schedule.units = s.inst.units;
    const entry = { keys: Array.from(keys), makespan: r.makespan, sumEnd: r.sumEnd, seed: result.seed, round: result.round };
    s.found.push(entry);
    s.found.sort((a, b) => a.makespan - b.makespan || a.sumEnd - b.sumEnd);
    s.found.length = Math.min(s.found.length, Math.max(o.migrate, 1));
    const improved = !s.best || r.makespan < s.best.makespan || (r.makespan === s.best.makespan && r.sumEnd < s.best.sumEnd);
    if (improved) s.best = { makespan: r.makespan, sumEnd: r.sumEnd, schedule, seed: result.seed, round: result.round };
    return { name: result.name, accepted: true, improved, makespan: r.makespan };
  }

  /** Per instance: critical-path baseline, best so far and room reference, in ticks and ms. */
  function summary() {
    return Object.entries(state).map(([name, s]) => {
      const ms = (t) => (t * s.inst.tick_us) / 1000;
      return { name, ops: s.tb.N, baseline: s.base.makespan, baselineMs: ms(s.base.makespan),
        best: s.best?.makespan ?? null, bestMs: s.best ? ms(s.best.makespan) : null,
        room: s.inst.reference?.room_predicted_ticks ?? null, slices: s.slices, rejected: s.rejected };
    });
  }

  return { options: o, state, arg, slices, absorb, summary };
}
