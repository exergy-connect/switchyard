/**
 * @file    decode.js
 *          The serial schedule decoder in plain JavaScript: the reference for the jax-js decoder (solver.js), which
 *          must give the same schedule for the same keys.
 *
 * Keys are one float32 priority per operation. N times: take the eligible operation (every predecessor placed) with
 * the highest key, lowest index on ties. For each option, find the earliest start at or after its predecessors' ends
 * such that for its whole duration the unit is idle and every resource has room for its demand, within the horizon
 * H. Take the option that ends first, lowest index on ties. An operation that fits nowhere fails: it "ends" at H, and
 * the schedule is infeasible.
 */
export const BIG = 1 << 30;

/**
 * Busy time as intervals: per unit, sorted disjoint [start, end) pairs; per resource, a step function of usage
 * (breakpoint times and the usage from each one on). A start that conflicts moves straight to the end of the busy
 * interval or over-full step it meets, so the work does not grow with the number of ticks: the schedule is the one
 * the tick-by-tick search would give.
 */
const lists = new WeakMap();

/** Predecessor and successor lists of the dense tables, built once per table set. */
function adjacency(tb) {
  let a = lists.get(tb);
  if (a) return a;
  const { N, pred, succ } = tb;
  a = { pred: [], succ: [] };
  for (let i = 0; i < N; i++) {
    const p = [];
    const s = [];
    for (let j = 0; j < N; j++) {
      if (pred[i * N + j]) p.push(j);
      if (succ[i * N + j]) s.push(j);
    }
    a.pred.push(Int32Array.from(p));
    a.succ.push(Int32Array.from(s));
  }
  lists.set(tb, a);
  return a;
}

/** Index of the first interval in sorted `ends` that ends after t. */
function firstEndingAfter(ends, t) {
  let lo = 0;
  let hi = ends.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ends[mid] > t) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Index of the step that holds tick t: the last breakpoint at or before t (times[0] is 0). */
function stepAt(times, t) {
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** A breakpoint at t (t > 0), keeping the usage from t on; returns its index. */
function split(times, values, t) {
  const i = stepAt(times, t);
  if (times[i] === t) return i;
  times.splice(i + 1, 0, t);
  values.splice(i + 1, 0, values[i]);
  return i + 1;
}

export function decode(tb, H, keys) {
  const { N, U, B, K, optUnit, optTicks, optDemand, predCount, capacity } = tb;
  const adj = adjacency(tb);
  const key = Float32Array.from(keys);
  const remain = Int32Array.from(predCount);
  const start = new Int32Array(N);
  const end = new Int32Array(N);
  const option = new Int32Array(N);
  const starts = Array.from({ length: U }, () => []);
  const ends = Array.from({ length: U }, () => []);
  const times = Array.from({ length: B }, () => [0]);
  const values = Array.from({ length: B }, () => [0]);
  // Eligible operations as a binary heap: highest key first, lowest index on ties.
  const heap = new Int32Array(N);
  let size = 0;
  const before = (i, j) => key[i] > key[j] || (key[i] === key[j] && i < j);
  const push = (i) => {
    let c = size++;
    while (c > 0) {
      const parent = (c - 1) >> 1;
      if (!before(i, heap[parent])) break;
      heap[c] = heap[parent];
      c = parent;
    }
    heap[c] = i;
  };
  const pop = () => {
    const top = heap[0];
    const last = heap[--size];
    let c = 0;
    for (;;) {
      let child = 2 * c + 1;
      if (child >= size) break;
      if (child + 1 < size && before(heap[child + 1], heap[child])) child++;
      if (!before(heap[child], last)) break;
      heap[c] = heap[child];
      c = child;
    }
    heap[c] = last;
    return top;
  };
  for (let i = 0; i < N; i++) if (remain[i] === 0) push(i);

  // The end of the first busy interval or over-full step within [t, e) for this unit and demand, or -1.
  const conflict = (u, dem, t, e) => {
    const s = starts[u];
    const f = ends[u];
    const i = firstEndingAfter(f, t);
    if (i < f.length && s[i] < e) return f[i];
    for (let b = 0; b < B; b++) {
      const d = dem[b];
      if (!d) continue;
      const steps = times[b];
      const v = values[b];
      for (let k = stepAt(steps, t); k < steps.length && steps[k] < e; k++) {
        if (v[k] + d > capacity[b]) return k + 1 < steps.length ? steps[k + 1] : BIG;
      }
    }
    return -1;
  };

  let failed = 0;
  for (let step = 0; step < N; step++) {
    const op = pop();
    let ready = 0;
    for (const p of adj.pred[op]) if (end[p] > ready) ready = end[p];
    let bestEnd = BIG;
    let bestK = -1;
    let bestT = 0;
    for (let k = 0; k < K; k++) {
      const d = optTicks[op * K + k];
      if (!d) continue;
      const u = optUnit[op * K + k];
      const dem = optDemand.subarray((op * K + k) * B, (op * K + k + 1) * B);
      let t = ready;
      while (t + d <= H) {
        const next = conflict(u, dem, t, t + d);
        if (next < 0) break;
        t = next;
      }
      if (t + d <= H && t + d < bestEnd) {
        bestEnd = t + d;
        bestK = k;
        bestT = t;
      }
    }
    for (const s of adj.succ[op]) if (--remain[s] === 0) push(s);
    if (bestK < 0) {
      failed++;
      start[op] = H;
      end[op] = H;
      option[op] = 0;
      continue;
    }
    const u = optUnit[op * K + bestK];
    const at = firstEndingAfter(ends[u], bestT);
    starts[u].splice(at, 0, bestT);
    ends[u].splice(at, 0, bestEnd);
    const dem = optDemand.subarray((op * K + bestK) * B, (op * K + bestK + 1) * B);
    for (let b = 0; b < B; b++) {
      if (!dem[b]) continue;
      const first = split(times[b], values[b], bestT);
      const last = split(times[b], values[b], bestEnd);
      for (let k = first; k < last; k++) values[b][k] += dem[b];
    }
    start[op] = bestT;
    end[op] = bestEnd;
    option[op] = bestK;
  }
  let makespan = 0;
  let sumEnd = 0;
  for (let i = 0; i < N; i++) {
    if (end[i] > makespan) makespan = end[i];
    sumEnd += end[i];
  }
  return { start, end, option, makespan, failed, sumEnd };
}

/** Lower is better: feasible schedules by makespan, then by the sum of ends; infeasible ones after all of them. */
export function score(H, N, makespan, failed, sumEnd) {
  return (failed ? H + failed : makespan) + sumEnd / (N * H + 1);
}

export function toSchedule(inst, result) {
  return {
    tick_us: inst.tick_us,
    makespan: result.makespan,
    ops: Array.from(result.start, (s, i) => ({ start: s, option: result.option[i] })),
  };
}
