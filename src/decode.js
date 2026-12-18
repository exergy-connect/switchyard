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

export function decode(tb, H, keys) {
  const { N, U, B, K, optUnit, optTicks, optDemand, pred, succ, predCount, capacity } = tb;
  const key = Float32Array.from(keys);
  const done = new Uint8Array(N);
  const remain = Int32Array.from(predCount);
  const start = new Int32Array(N);
  const end = new Int32Array(N);
  const option = new Int32Array(N);
  const busy = new Uint8Array(U * H);
  const usage = new Int32Array(B * H);
  let failed = 0;
  for (let step = 0; step < N; step++) {
    let op = -1;
    for (let i = 0; i < N; i++) if (!done[i] && remain[i] === 0 && (op < 0 || key[i] > key[op])) op = i;
    let ready = 0;
    for (let p = 0; p < N; p++) if (pred[op * N + p] && end[p] > ready) ready = end[p];
    let bestEnd = BIG;
    let bestK = -1;
    let bestT = 0;
    for (let k = 0; k < K; k++) {
      const d = optTicks[op * K + k];
      if (!d) continue;
      const u = optUnit[op * K + k];
      const dem = optDemand.subarray((op * K + k) * B, (op * K + k + 1) * B);
      let run = 0;
      let t0 = -1;
      for (let t = ready; t < H; t++) {
        let clear = !busy[u * H + t];
        for (let b = 0; clear && b < B; b++) clear = usage[b * H + t] + dem[b] <= capacity[b];
        run = clear ? run + 1 : 0;
        if (run === d) {
          t0 = t - d + 1;
          break;
        }
      }
      if (t0 >= 0 && t0 + d < bestEnd) {
        bestEnd = t0 + d;
        bestK = k;
        bestT = t0;
      }
    }
    done[op] = 1;
    for (let s = 0; s < N; s++) if (succ[op * N + s]) remain[s]--;
    if (bestK < 0) {
      failed++;
      start[op] = H;
      end[op] = H;
      option[op] = 0;
      continue;
    }
    const u = optUnit[op * K + bestK];
    const dem = optDemand.subarray((op * K + bestK) * B, (op * K + bestK + 1) * B);
    for (let t = bestT; t < bestEnd; t++) {
      busy[u * H + t] = 1;
      for (let b = 0; b < B; b++) usage[b * H + t] += dem[b];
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
