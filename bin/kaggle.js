#!/usr/bin/env node
/**
 * @file    kaggle.js
 *          Write a self-contained Kaggle notebook that solves instances in Kaggle's default CPU session.
 *
 *          bin/kaggle.js <instance.json>... [--out switchyard.ipynb] [--population 256] [--seconds 3600]
 *                        [--generations 1000000]
 *
 * The notebook carries a tar.gz of switchyard's bin/ and src/ and the instances. It installs Node 22 if the image
 * has no Node 22 or later (Internet on), then solves the instances one after another on worker threads, one per
 * core of the session, each for at most --seconds and --generations. It keeps each best schedule in
 * /kaggle/working/schedule-<instance>.json as it improves, and checks them at the end. Accelerator: None.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { load } from '../src/load.js';

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string', default: 'switchyard.ipynb' },
    population: { type: 'string', default: '256' },
    seconds: { type: 'string', default: '3600' },
    generations: { type: 'string', default: '1000000' },
  },
});
if (!positionals.length) {
  console.error('usage: bin/kaggle.js <instance.json>... [--out f.ipynb] [--population n] [--seconds s] [--generations g]');
  process.exit(2);
}
const names = positionals.map((f) => path.basename(f, '.json'));
if (new Set(names).size !== names.length) throw new Error('instance file names must differ');
const insts = positionals.map(load);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'switchyard-kaggle-'));
const b = path.join(stage, 'bundle');
for (const d of ['bin', 'src']) fs.cpSync(path.join(root, d), path.join(b, 'switchyard', d), { recursive: true });
for (const f of ['package.json', 'LICENSE']) fs.copyFileSync(path.join(root, f), path.join(b, 'switchyard', f));
fs.mkdirSync(path.join(b, 'instances'));
positionals.forEach((f, i) => fs.copyFileSync(f, path.join(b, 'instances', `${names[i]}.json`)));
const tgz = path.join(stage, 'bundle.tar.gz');
execFileSync('tar', ['-czf', tgz, '--owner=0', '--group=0', '-C', stage, 'bundle']);
const payload = fs.readFileSync(tgz).toString('base64');
fs.rmSync(stage, { recursive: true, force: true });

const md = (text) => ({ cell_type: 'markdown', metadata: {}, source: text });
const code = (text) => ({ cell_type: 'code', metadata: {}, execution_count: null, outputs: [], source: text });
const wrap = (s, n = 120) => s.match(new RegExp(`.{1,${n}}`, 'g')).map((l) => `    "${l}"\n`).join('');

const cells = [
  md(`# Switchyard: ${insts.length} instance${insts.length > 1 ? 's' : ''}

${insts.map((inst, i) => `- \`${names[i]}\`: ${inst.name}, ${inst.ops.length} operations on ${inst.units.length} units`).join('\n')}

Searches for a short schedule of each, one after another, on worker threads (one per core of the session), and
keeps each best in \`schedule-<instance>.json\` as it improves. Accelerator: **None** (the default CPU session).
Turn **Internet** on if the image has no Node 22.`),
  code(`import base64, io, os, pathlib, tarfile
WORK = pathlib.Path('/kaggle/working') if pathlib.Path('/kaggle/working').is_dir() else pathlib.Path.cwd()
POPULATION, SECONDS, GENERATIONS = ${+o.population}, ${+o.seconds}, ${+o.generations}
NAMES = ${JSON.stringify(names)}
BUNDLE = (
${wrap(payload)})
with tarfile.open(fileobj=io.BytesIO(base64.b64decode(BUNDLE)), mode='r:gz') as t:
    try:
        t.extractall(WORK, filter='data')
    except TypeError:  # Python without extraction filters
        t.extractall(WORK)
APP = WORK / 'bundle'
print('unpacked to', APP, '-', os.cpu_count(), 'CPUs')`),
  code(`import re, shutil, subprocess, urllib.request
def node_major(exe):
    try:
        return int(re.match(r'v(\\d+)', subprocess.run([exe, '--version'], capture_output=True, text=True).stdout).group(1))
    except Exception:
        return 0
NODE = shutil.which('node') or 'node'
if node_major(NODE) < 22:
    base = 'https://nodejs.org/dist/latest-v22.x/'
    sums = urllib.request.urlopen(base + 'SHASUMS256.txt').read().decode()
    name = re.search(r'(node-v[\\d.]+-linux-x64\\.tar\\.xz)', sums).group(1)
    urllib.request.urlretrieve(base + name, WORK / name)
    subprocess.run(['tar', '-xJf', str(WORK / name), '-C', str(WORK)], check=True)
    NODE = str(WORK / name[:-len('.tar.xz')] / 'bin' / 'node')
print(subprocess.run([NODE, '--version'], capture_output=True, text=True).stdout.strip(), 'at', NODE)`),
  code(`cli = str(APP / 'switchyard/bin/switchyard.js')
for name in NAMES:
    with subprocess.Popen([NODE, cli, 'solve', str(APP / 'instances' / f'{name}.json'), '--population', str(POPULATION),
                           '--seconds', str(SECONDS), '--generations', str(GENERATIONS), '--every', '500',
                           '--out', str(WORK / f'schedule-{name}.json')],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, cwd=APP) as p:
        for line in p.stdout:
            print(f'{name}: {line}', end='')
    print(name, 'exit', p.returncode, flush=True)`),
  code(`for name in NAMES:
    r = subprocess.run([NODE, cli, 'check', str(APP / 'instances' / f'{name}.json'), str(WORK / f'schedule-{name}.json')],
                       capture_output=True, text=True)
    print(name, (r.stdout or r.stderr).strip())`),
];

const nb = {
  cells,
  metadata: {
    kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
    language_info: { name: 'python' },
  },
  nbformat: 4,
  nbformat_minor: 5,
};
fs.writeFileSync(o.out, JSON.stringify(nb, null, 1) + '\n');
console.log(`wrote ${o.out}: ${(payload.length / 1024).toFixed(0)} KiB bundle`);
