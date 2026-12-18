/**
 * @file    instance.js
 *          Load and validate an instance, and lay it out as the dense tables the decoders use.
 *
 * An instance (JSON):
 *   tick_us    duration of one tick, for reporting
 *   units      names of the units; each runs one operation at a time
 *   resources  [{name, capacity}]: shared rates (e.g. DRAM MB/s); running operations' demands may not exceed them
 *   ops        [{name, after: [op index...], options: [{unit, ticks, demand: [per resource]}]}]
 * An operation runs once, on one of its options, for that option's ticks, after every operation in `after` ends.
 */
export function validate(inst) {
  const U = inst.units.length;
  const B = inst.resources.length;
  const N = inst.ops.length;
  if (!U || !N) throw new Error('instance needs units and ops');
  inst.ops.forEach((op, i) => {
    if (!op.options.length) throw new Error(`op ${i} (${op.name}) has no options`);
    for (const p of op.after) if (!(Number.isInteger(p) && p >= 0 && p < N && p !== i)) throw new Error(`op ${i}: bad predecessor ${p}`);
    for (const o of op.options) {
      if (!(Number.isInteger(o.unit) && o.unit >= 0 && o.unit < U)) throw new Error(`op ${i}: bad unit ${o.unit}`);
      if (!(Number.isInteger(o.ticks) && o.ticks >= 1)) throw new Error(`op ${i}: ticks must be an integer >= 1`);
      if (o.demand.length !== B || !o.demand.every((d, r) => Number.isInteger(d) && d >= 0 && d <= inst.resources[r].capacity))
        throw new Error(`op ${i}: demand must be ${B} integers within capacity`);
    }
  });
  topoOrder(inst);
  return inst;
}

/** Operations in dependency order; throws on a cycle. */
export function topoOrder(inst) {
  const N = inst.ops.length;
  const indeg = inst.ops.map((op) => op.after.length);
  const succ = successors(inst);
  const order = [];
  const queue = indeg.flatMap((d, i) => (d ? [] : [i]));
  while (queue.length) {
    const i = queue.shift();
    order.push(i);
    for (const s of succ[i]) if (--indeg[s] === 0) queue.push(s);
  }
  if (order.length !== N) throw new Error('dependency cycle');
  return order;
}

export function successors(inst) {
  const succ = inst.ops.map(() => []);
  inst.ops.forEach((op, i) => op.after.forEach((p) => succ[p].push(i)));
  return succ;
}

/** Longest path from each operation to the end, with each operation at its shortest option. */
export function bottomLevels(inst) {
  const succ = successors(inst);
  const level = new Array(inst.ops.length).fill(0);
  for (const i of topoOrder(inst).reverse()) {
    const own = Math.min(...inst.ops[i].options.map((o) => o.ticks));
    level[i] = own + Math.max(0, ...succ[i].map((s) => level[s]));
  }
  return level;
}

/**
 * Dense tables. K is the most options any operation has; missing options have ticks 0.
 *   optUnit [N*K], optTicks [N*K], optDemand [N*K*B], pred [N*N] (row: op, column: predecessor), succ [N*N],
 *   predCount [N], capacity [B]
 */
export function tables(inst) {
  const N = inst.ops.length;
  const U = inst.units.length;
  const B = inst.resources.length;
  const K = Math.max(...inst.ops.map((op) => op.options.length));
  const optUnit = new Int32Array(N * K);
  const optTicks = new Int32Array(N * K);
  const optDemand = new Int32Array(N * K * B);
  const pred = new Int32Array(N * N);
  const succ = new Int32Array(N * N);
  const predCount = new Int32Array(N);
  inst.ops.forEach((op, i) => {
    op.options.forEach((o, k) => {
      optUnit[i * K + k] = o.unit;
      optTicks[i * K + k] = o.ticks;
      o.demand.forEach((d, r) => (optDemand[(i * K + k) * B + r] = d));
    });
    for (const p of new Set(op.after)) {
      pred[i * N + p] = 1;
      succ[p * N + i] = 1;
      predCount[i]++;
    }
  });
  const capacity = Int32Array.from(inst.resources, (r) => r.capacity);
  return { N, U, B, K, optUnit, optTicks, optDemand, pred, succ, predCount, capacity };
}
