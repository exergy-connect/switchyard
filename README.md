# switchyard

<img width="1408" height="768" alt="Gemini_Generated_Image_ba927a009a017684" src="https://github.com/user-attachments/assets/35aa646a-e5ce-442f-bfdf-692cf8bb8119" />

Places and orders the operations of a task graph on heterogeneous units (CPU cores, NPU cores, a GPU queue) under
shared bandwidth limits, to make the whole graph finish as early as possible. The search runs on GPUs with
[jax-js](https://github.com/ekzhang/jax-js) through [jax-native](https://github.com/exergy-connect/jax-native)'s
devices, or on the CPU through jax-js's `wasm`.

The first instances come from micro-root's model of the RK3588 (Orange Pi 5): one Whisper medium encoder layer
with NPU projections, on the A55 and A76 cores, three NPU cores and the Mali GPU, under the DRAM and CPU-cluster
bandwidth limits measured on the board (`examples/`). `piper-synthesis-557-all.json` is a whole Piper
text-to-speech synthesis (en_US-ljspeech-medium, 557 frames) cut into 539 pieces, each of which may run on CPU
cores 2-7, an NPU core or Mali; CPU costs are measured, NPU and Mali costs are modelled. Mali runs at 700 MHz,
set through the firmware's SCMI clock: a Whisper attention head takes 5.29 ms at 375 frames, against 24.1 ms at
the earlier 198 MHz.

## Instance

```json
{
  "name": "...", "tick_us": 50,
  "units": ["CPU2", "CPU3", "NPU0"],
  "resources": [{"name": "dram", "capacity": 29070}, {"name": "cpu-cluster", "capacity": 14500}],
  "ops": [{"name": "norm b1", "after": [], "options": [{"unit": 0, "ticks": 5, "demand": [2694, 2694]}]}]
}
```

Time is in integer ticks. An operation runs once, on one of its options: on that unit, for that many ticks, with
that demand on every resource. It starts once every operation in `after` has ended. A unit runs one operation
at a time. At every tick, the demands of the running operations add up to no more than each resource's capacity.
Work waits for bandwidth. It does not slow down. An option whose demand alone would exceed a capacity has to be
stretched by whoever writes the instance.

micro-root writes instances with `tools/slothy/system.py <slothy clone> --export <file>`.

## How it searches

A schedule is a key (priority) per operation. The **decoder** turns keys into a schedule. It repeatedly takes the
eligible operation with the highest key and places it at its earliest feasible start, on the option that ends
first. A feasible start means the unit is idle and every resource has room for the whole duration. This is a
serial schedule-generation scheme: every decoded schedule is valid, and some keys decode to an optimal one.

The **search** is a biased random-key genetic algorithm (BRKGA). The elite fraction carries over. A fraction is
fresh random keys. The rest are children that take each key from an elite parent with probability `rho`, and from
a non-elite parent otherwise. The first generation includes the critical-path list schedule (keys = longest path
to the end) and noisy copies of it.

The decoder runs in one of two places, with the same results:

- **Worker threads** (`--device cpu`, the default): `src/decode.js` in plain JavaScript, one thread per core
  (`--threads`). It stops scanning at the first window that fits, which makes it the fastest decoder for graphs
  of this size.
- **A jax-js device** (`wasm`, `ptx`, `opencl`, `rk3588`): the whole population at once. jax-js has no
  `while_loop`, `scan` or `cond`, so one jitted step places the next operation of every individual, and the host
  calls it once per operation. State is int32: unit busy profiles `[P, U, H]` and resource usage `[P, B, H]` over
  a horizon of `H` ticks, with a prefix-sum window test. jax-js queues work as it is called, and a queued step
  keeps its temporaries, so the decoder waits for the device every few steps (about 256 MiB in flight).

After every search, `src/decode.js` re-decodes the best keys on the host and must reproduce the search's result
exactly. `src/check.js` then verifies the schedule independently of both decoders. With `--out`, the best
schedule is written whenever it improves.

The horizon is the critical-path schedule's makespan times `--horizon` (1.2). Keys that do not fit within it
decode as infeasible and rank last.

## Run

Node 22 or later:

```sh
bin/switchyard.js baseline examples/whisper-encoder-375-all.json
bin/switchyard.js solve examples/whisper-encoder-375-all.json --population 256 --seconds 120 --out schedule.json
bin/switchyard.js check examples/whisper-encoder-375-all.json schedule.json
```

On a jax-js device (`--device ptx` etc.), set `JAX_JS` to jax-js built with jax-native's hooks (jax-native's
`scripts/jax-js.sh`) and `JAX_NATIVE` to a jax-native checkout with its addons built, or install `@jax-js/jax`
and `@jax-native/<device>`.

A schedule is `{tick_us, makespan, units, ops: [{start, option}]}`, one entry per operation in instance order.

## Kaggle

```sh
bin/kaggle.js examples/whisper-encoder-375-all.json --out switchyard.ipynb --population 256 --seconds 3600
```

The notebook runs in Kaggle's default CPU session (Accelerator: None, 4 cores), which uses no GPU or TPU
quota. It is self-contained: it carries switchyard and the instance, about 26 KiB. It installs Node 22 if the
image lacks Node 22 or later, which needs Internet on. It solves on one worker thread per core, keeps the best
schedule in `/kaggle/working/schedule.json` as it improves, and checks it at the end.

## DCP

`bin/dcp.js` runs the search on [DCP](https://dcp.dev) as islands. Each slice is one (instance, seed) pair: the
BRKGA with the plain decoder on one core for `--seconds`. Later rounds start each island from the best keys found so
far for its instance. The host re-decodes every returned key set and checks the schedule before keeping it, so a
faulty or dishonest worker can only waste its slice. The best schedule per instance goes to
`<out>/schedule-<name>.json`.

```sh
node bin/dcp.js tiles-*.json --seeds 8 --rounds 2 --seconds 120 --simulate   # rehearse here, nothing goes to DCP
npm install dcp-client
node bin/dcp.js tiles-*.json --seeds 8 --rounds 2 --seconds 120 --out dcp-schedules
```

The work function is a single source text built from `instance.js`, `decode.js` and `solver.js` (`src/islands.js`),
with no `job.requires` modules. `--simulate` runs it the way a sandbox does: rebuilt from that text with only
`progress()` in scope, with data and results passed through JSON. Credentials come from the environment or `.env`
and are never printed: `DCP_API_KEY` is the identity that owns the job, and `DCP_GROUP=<attachKey>:<attachSecret>`
selects a compute group (unset means the global group). dcp-client's default keystore pays.

`web/` launches the same jobs from a browser through `window.dcp`. `npm run pages` (`scripts/pages.js`, with esbuild:
`npm install --no-save esbuild`) bundles and minifies it into `docs/`, with the work function built from `src/` and
minified at build time, so the site carries no source files. `.github/workflows/pages.yml` does that on every push to
`main` that touches the page or the solver, and publishes `docs/` on GitHub Pages (Settings, Pages: Source = GitHub
Actions). `docs/` is build output and not committed. Locally: `npm run pages`, then `python3 -m http.server -d docs`.
The page has a drop zone for instances, the search options, and your DCP account (API key and compute groups, stored
in that browser only). Rehearse here runs the slices in a Web Worker, and Run on DCP dispatches them. "This browser also
works on the job" joins the page as a DCP browser worker, limited to that job, so the tab computes slices too. A private
compute group is joined with the attach key unless separate join credentials are entered. Each instance's best
schedule can be downloaded once it is found.

The page also registers WebMCP tools (`submit_dcp_job` and `get_dcp_results`) so a browser agent can load instances
and submit the same DCP job. `submit_dcp_job` accepts `browserWorker` to turn the in-page worker on or off. The identity API key is never a tool argument: it stays in the browser, and the user
enters it on the page first. Registration uses `window.toolManager` when that is present, otherwise
`document.modelContext`.

## Results

RK3588 (Orange Pi 5), one Whisper medium encoder layer at 375 frames, 312 operations. micro-root's model of the
room's current schedule predicts 47.15 ms, against 47.16 ms measured. That schedule runs in phases on CPUs 2-7
and the NPU.

| Units | Schedule | Makespan | Search |
|---|---|---:|---|
| CPUs 2-7, NPU | Room, phased (model) | 47.15 ms | |
| CPUs 2-7, NPU | Critical-path list schedule | 37.20 ms | instant |
| CPUs 2-7, NPU | BRKGA, population 256, 120 s | 34.55 ms | Quadro T1000 (`ptx`), 347 schedules/s |
| All: CPUs 0-7, NPU, GPU | Critical-path list schedule | 32.20 ms | instant |
| All: CPUs 0-7, NPU, GPU | BRKGA, population 256, 600 s | 28.25 ms | Kaggle CPU session, 4 worker threads, 2,122 schedules/s |

The all-unit rows use Mali at 700 MHz. At 198 MHz they were 34.95 ms (list schedule) and 31.55 ms (BRKGA, 30 s,
4 worker threads); on Kaggle at 700 MHz the BRKGA had 28.65 ms after 62 s.

Every schedule passed the checker.
