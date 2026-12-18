/**
 * @file    pool.js
 *          The decoder of decode.js on a pool of worker threads, one per core: the same interface as the jax-js
 *          decoder (run(keys) -> {makespan, sumEnd, failed}), and the same results.
 */
import os from 'node:os';
import { Worker } from 'node:worker_threads';

const workerSource = `
const { parentPort, workerData } = require('node:worker_threads');
import(workerData.decode).then(({ decode }) => {
  const { tb, H } = workerData;
  parentPort.on('message', ({ id, keys, count }) => {
    const N = tb.N;
    const makespan = new Int32Array(count), sumEnd = new Int32Array(count), failed = new Int32Array(count);
    for (let p = 0; p < count; p++) {
      const r = decode(tb, H, keys.subarray(p * N, (p + 1) * N));
      makespan[p] = r.makespan; sumEnd[p] = r.sumEnd; failed[p] = r.failed;
    }
    parentPort.postMessage({ id, makespan, sumEnd, failed }, [makespan.buffer, sumEnd.buffer, failed.buffer]);
  });
  parentPort.postMessage({ ready: true });
});
`;

export function threadCount() {
  return os.availableParallelism ? os.availableParallelism() : os.cpus().length;
}

export async function makePool(tb, H, P, threads = threadCount()) {
  const decodeUrl = new URL('./decode.js', import.meta.url).href;
  const workers = await Promise.all(
    Array.from({ length: Math.min(threads, P) }, () => new Promise((resolve, reject) => {
      const w = new Worker(workerSource, { eval: true, workerData: { tb, H, decode: decodeUrl } });
      w.once('message', () => resolve(w));
      w.once('error', reject);
    })),
  );
  const { N } = tb;

  async function run(keys) {
    const makespan = new Int32Array(P), sumEnd = new Int32Array(P), failed = new Int32Array(P);
    const per = Math.ceil(P / workers.length);
    await Promise.all(workers.map((w, i) => {
      const from = i * per, count = Math.max(0, Math.min(per, P - from));
      if (!count) return null;
      const slice = keys.slice(from * N, (from + count) * N);
      return new Promise((resolve, reject) => {
        const onMessage = (r) => {
          w.off('error', reject);
          makespan.set(r.makespan, from);
          sumEnd.set(r.sumEnd, from);
          failed.set(r.failed, from);
          resolve();
        };
        w.once('message', onMessage);
        w.once('error', reject);
        w.postMessage({ id: i, keys: slice, count }, [slice.buffer]);
      });
    }));
    return { makespan, sumEnd, failed };
  }

  async function dispose() {
    await Promise.all(workers.map((w) => w.terminate()));
  }
  return { run, dispose, threads: workers.length };
}
