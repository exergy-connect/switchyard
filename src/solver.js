/**
 * @file    solver.js
 *          The decoder of decode.js on a jax-js device, for a whole population at once, and the search around it.
 *
 * jax-js has no while_loop, scan or cond, so the decoder is one jitted step that places the next operation of every
 * individual; the host calls it N times per generation. Everything but the keys is int32, so every device gives the
 * same schedules as decode.js, bit for bit.
 *
 * The search is a biased random-key genetic algorithm (BRKGA) on the host: the best fraction of each generation
 * carries over, a fraction is new random keys, and the rest are children of an elite and a non-elite parent that take
 * each key from the elite parent with probability rho. One individual of the first generation has the operations'
 * bottom levels (longest path to the end) as keys, the classic critical-path list schedule; a few more are that with
 * noise.
 */
import { bottomLevels } from './instance.js';
import { BIG, decode, score } from './decode.js';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Keys of the critical-path list schedule: bottom levels scaled into [0, 1). */
export function criticalPathKeys(inst) {
  const level = bottomLevels(inst);
  const top = Math.max(...level) + 1;
  return Float32Array.from(level, (l) => l / top);
}

/** A horizon: the critical-path schedule's makespan times `factor`. Serial execution bounds the search for it. */
export function horizon(inst, tb, factor) {
  const serial = inst.ops.reduce((s, op) => s + Math.min(...op.options.map((o) => o.ticks)), 0);
  const base = decode(tb, serial, criticalPathKeys(inst));
  const maxTicks = Math.max(...tb.optTicks);
  return { H: Math.max(Math.ceil(base.makespan * factor), maxTicks), base };
}

export function makeDecoder(jax, tb, H, P, inflightBytes = 256 << 20) {
  const { numpy: np, jit } = jax;
  const { N, U, B, K } = tb;
  // A step's temporaries: about a dozen int32 arrays of P x K x H.
  const every = Math.max(1, Math.floor(inflightBytes / (12 * 4 * P * K * H)));
  const i32 = { dtype: np.int32 };
  const T = {
    pred: np.array(tb.pred, i32).reshape([N, N]),
    succ: np.array(tb.succ, i32).reshape([N, N]),
    unit: np.array(tb.optUnit, i32).reshape([N, K]),
    ticks: np.array(tb.optTicks, i32).reshape([N, K]),
    demand: np.array(tb.optDemand, i32).reshape([N, K * B]),
    capacity: np.array(tb.capacity, i32).reshape([1, 1, B, 1]),
    predCount: np.array(tb.predCount, i32).reshape([1, N]),
  };
  const tables = () => Object.fromEntries(Object.entries(T).map(([k, v]) => [k, v.ref]));
  const int = (x) => x.astype(np.int32);

  const step = jit((s, t, keys) => {
    // The operation: highest key among the eligible.
    const eligible = s.done.ref.add(s.remain.ref).equal(0);
    const op = int(np.argmax(np.where(eligible, keys, -1), 1));
    const onehot = np.arange(N).reshape([1, N]).equal(op.ref.reshape([P, 1]));
    const ready = np.max(np.where(np.take(t.pred, op.ref, 0).greater(0), s.end.ref, 0), 1).reshape([P, 1, 1]);
    const unit = np.take(t.unit, op.ref, 0);
    const ticks = np.take(t.ticks, op.ref, 0);
    const demand = np.take(t.demand, op.ref, 0).reshape([P, K, B]);
    // Per option and tick: is the unit busy or a resource short?
    const rows = np.arange(P).reshape([P, 1]).mul(U).add(unit.ref).reshape([P * K]);
    const busy = np.take(s.busy.ref, rows, 0).reshape([P, K, H]);
    const short = np.any(
      s.usage.ref.reshape([P, 1, B, H]).add(demand.ref.reshape([P, K, B, 1])).greater(t.capacity),
      2,
    );
    const bad = np.maximum(int(short), busy);
    // Bad ticks in [t, t + ticks): inclusive prefix sums at the window's last tick and at t, plus bad[t].
    const sums = np.cumsum(bad.ref, 2);
    const iota = np.arange(H).reshape([1, 1, H]);
    const last = np.clip(iota.ref.add(ticks.ref.reshape([P, K, 1])).sub(1), 0, H - 1);
    const window = np.takeAlongAxis(sums.ref, int(last), 2).sub(sums).add(bad);
    const valid = int(window.equal(0))
      .mul(int(iota.ref.greaterEqual(ready)))
      .mul(int(iota.add(ticks.ref.reshape([P, K, 1])).lessEqual(H)))
      .mul(int(ticks.ref.reshape([P, K, 1]).greater(0)));
    const first = int(np.argmax(valid.ref, 2));
    const found = np.max(valid, 2).greater(0);
    const ends = np.where(found, first.ref.add(ticks.ref), BIG);
    const k = int(np.argmin(ends.ref, 1)).reshape([P, 1]);
    const ok = np.min(ends, 1).less(BIG);
    const at = int(np.takeAlongAxis(first, k.ref, 1).reshape([P]));
    const dur = np.takeAlongAxis(ticks, k.ref, 1).reshape([P]);
    const chosen = np.takeAlongAxis(unit, k.ref, 1).reshape([P, 1, 1]);
    const use = np.takeAlongAxis(demand, k.reshape([P, 1, 1]), 1).reshape([P, B, 1]);
    const stop = at.ref.add(dur);
    // Occupy [at, stop) on the chosen unit and resources.
    const tick = np.arange(H).reshape([1, H]);
    const span = int(tick.ref.greaterEqual(at.ref.reshape([P, 1])))
      .mul(int(tick.less(stop.ref.reshape([P, 1]))))
      .mul(int(ok.ref.reshape([P, 1])))
      .reshape([P, 1, H]);
    const onUnit = int(np.arange(U).reshape([1, U, 1]).equal(chosen));
    return {
      done: s.done.add(int(onehot.ref)),
      remain: s.remain.sub(np.take(t.succ, op, 0)),
      end: np.where(onehot, np.where(ok.ref, stop, H).reshape([P, 1]), s.end),
      busy: s.busy.add(onUnit.mul(span.ref).reshape([P * U, H])),
      usage: s.usage.add(use.mul(span)),
      failed: s.failed.add(int(ok).mul(-1).add(1)),
    };
  });

  const summary = jit((s) => ({
    makespan: np.max(s.end.ref, 1),
    sumEnd: np.sum(s.end, 1),
    failed: s.failed,
  }));

  /** Decode P individuals' keys (Float32Array of P*N); returns host arrays of makespan, failed and sumEnd. */
  async function run(keys) {
    let s = {
      done: np.zeros([P, N], i32),
      remain: np.zeros([P, N], i32).add(T.predCount.ref),
      end: np.zeros([P, N], i32),
      busy: np.zeros([P * U, H], i32),
      usage: np.zeros([P, B, H], i32),
      failed: np.zeros([P], i32),
    };
    const k = np.array(keys).reshape([P, N]);
    // Calls only queue work; each queued step holds its temporaries until it runs. Wait every few steps so that
    // about `inflightBytes` of them are queued at a time.
    for (let i = 0; i < N; i++) {
      s = step(s, tables(), k.ref);
      if ((i + 1) % every === 0) await s.failed.ref.data();
    }
    k.dispose();
    const out = summary(s);
    const [makespan, sumEnd, failed] = await Promise.all([out.makespan.data(), out.sumEnd.data(), out.failed.data()]);
    return { makespan, sumEnd, failed };
  }

  function dispose() {
    for (const v of Object.values(T)) v.dispose();
  }
  return { run, dispose };
}

/**
 * Search. `decoderFor(H, P)` returns a decoder (makeDecoder on a jax-js device, or makePool). Options: population,
 * generations, seconds, seed, elite, mutants, rho, noise, initial (key arrays to start from), onGeneration(info),
 * onImprove(best, H).
 * Returns the best keys, their decoder's result, the horizon and the critical-path baseline.
 */
export async function solve(decoderFor, inst, tb, opts) {
  const P = opts.population;
  const { N } = tb;
  const { H, base } = horizon(inst, tb, opts.horizon);
  const decoder = await decoderFor(H, P);
  const rand = mulberry32(opts.seed);
  const nElite = Math.max(1, Math.round(P * opts.elite));
  const nMutant = Math.round(P * opts.mutants);
  const cp = criticalPathKeys(inst);

  let keys = new Float32Array(P * N);
  for (let p = 0; p < P; p++)
    for (let j = 0; j < N; j++) {
      const seeded = p < Math.max(1, P >> 4);
      keys[p * N + j] = seeded ? Math.min(0.999999, Math.max(0, cp[j] + (p ? opts.noise * (rand() - 0.5) : 0))) : rand();
    }

  // Keys carried over from other islands (opts.initial) replace the first noisy critical-path individuals.
  (opts.initial || []).slice(0, P - 1).forEach((k, i) => keys.set(Float32Array.from(k), (i + 1) * N));

  let best = { score: Infinity };
  const started = performance.now();
  let gen = 0;
  for (; gen < opts.generations; gen++) {
    const r = await decoder.run(keys);
    const scores = Array.from({ length: P }, (_, p) => score(H, N, r.makespan[p], r.failed[p], r.sumEnd[p]));
    const order = scores.map((_, p) => p).sort((a, b) => scores[a] - scores[b] || a - b);
    const top = order[0];
    if (scores[top] < best.score)
      best = {
        score: scores[top],
        keys: keys.slice(top * N, (top + 1) * N),
        makespan: r.makespan[top],
        failed: r.failed[top],
        sumEnd: r.sumEnd[top],
        generation: gen,
      };
    if (best.generation === gen) await opts.onImprove?.(best, H);
    const seconds = (performance.now() - started) / 1000;
    opts.onGeneration?.({ gen, seconds, best, H, P });
    if (seconds >= opts.seconds || gen + 1 === opts.generations) break;

    const next = new Float32Array(P * N);
    for (let e = 0; e < nElite; e++) next.set(keys.subarray(order[e] * N, (order[e] + 1) * N), e * N);
    for (let p = nElite; p < P - nMutant; p++) {
      const a = order[Math.floor(rand() * nElite)] * N;
      const b = order[nElite + Math.floor(rand() * (P - nElite))] * N;
      for (let j = 0; j < N; j++) next[p * N + j] = rand() < opts.rho ? keys[a + j] : keys[b + j];
    }
    for (let p = P - nMutant; p < P; p++) for (let j = 0; j < N; j++) next[p * N + j] = rand();
    keys = next;
  }
  await decoder.dispose();
  return { best, H, base, generations: gen + 1, seconds: (performance.now() - started) / 1000 };
}
