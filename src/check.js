/**
 * @file    check.js
 *          Verify a schedule against its instance, independently of how it was found.
 *
 * A schedule: {ops: [{start, option}]} in ticks, one entry per operation. Checks: a valid option, every predecessor
 * ended before the start, no unit runs two operations at once, and no resource's summed demand exceeds its capacity
 * in any tick. Returns {makespan, errors}.
 */
export function check(inst, schedule) {
  const errors = [];
  const N = inst.ops.length;
  if (!schedule || !Array.isArray(schedule.ops) || schedule.ops.length !== N)
    return { makespan: NaN, errors: [`schedule must have ${N} ops`] };
  const end = new Array(N);
  const placed = schedule.ops.map((s, i) => {
    const o = inst.ops[i].options[s.option];
    if (!o || !Number.isInteger(s.start) || s.start < 0) {
      errors.push(`op ${i} (${inst.ops[i].name}): bad option or start`);
      return null;
    }
    end[i] = s.start + o.ticks;
    return { i, start: s.start, end: end[i], o };
  });
  if (errors.length) return { makespan: NaN, errors };

  inst.ops.forEach((op, i) => {
    for (const p of op.after)
      if (end[p] > placed[i].start) errors.push(`op ${i} (${op.name}) starts at ${placed[i].start}, before op ${p} ends at ${end[p]}`);
  });

  const byUnit = inst.units.map(() => []);
  for (const p of placed) byUnit[p.o.unit].push(p);
  byUnit.forEach((list, u) => {
    list.sort((a, b) => a.start - b.start);
    for (let j = 1; j < list.length; j++)
      if (list[j].start < list[j - 1].end)
        errors.push(`unit ${inst.units[u]}: op ${list[j - 1].i} and op ${list[j].i} overlap`);
  });

  const makespan = Math.max(0, ...end);
  inst.resources.forEach((res, r) => {
    const use = new Float64Array(makespan + 1);
    for (const p of placed) {
      use[p.start] += p.o.demand[r];
      use[p.end] -= p.o.demand[r];
    }
    let level = 0;
    for (let t = 0; t < makespan; t++) {
      level += use[t];
      if (level > res.capacity) {
        errors.push(`resource ${res.name}: ${level} > ${res.capacity} at tick ${t}`);
        break;
      }
    }
  });
  return { makespan, errors };
}
