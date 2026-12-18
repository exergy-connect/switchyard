#!/usr/bin/env node
/**
 * @file    pages.js
 *          Build the GitHub Pages site into docs/: the page (web/) as one minified ES module, with the DCP work
 *          function built from src/ (islands.js workSource) and minified at build time, the minified stylesheet, and
 *          the example instance, and stamps the page with the build date and git hash. docs/ is build output;
 *          .github/workflows/pages.yml runs this and deploys it.
 *          Needs esbuild (npm install --no-save esbuild).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { WORK_FILES, workSource } from '../src/islands.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'docs');
const example = 'whisper-encoder-375-cpus2-7-measured.json';

function gitHash() {
  try {
    return execFileSync('git', ['-c', `safe.directory=${root}`, 'rev-parse', '--short', 'HEAD'], {
      cwd: root, encoding: 'utf8',
    }).trim();
  } catch {
    return 'unknown';
  }
}
const builtAt = new Date().toISOString();
const builtHash = gitHash();

// The work function: one function expression, minified on its own so that DCP receives it as text.
const texts = Object.fromEntries(WORK_FILES.map((f) => [f, fs.readFileSync(path.join(root, 'src', f), 'utf8')]));
// The assignment keeps esbuild from dropping the otherwise unused expression; it is cut off again.
const minified = await esbuild.transform(`globalThis.__switchyardWork=(${workSource(texts)});`, { minify: true, target: 'es2022' });
const prefix = 'globalThis.__switchyardWork=';
const code = minified.code.trim();
if (!code.startsWith(prefix)) throw new Error('minified work function: unexpected shape');
const work = code.slice(prefix.length).replace(/;$/, '').replace(/^\((.*)\)$/s, '$1');
// Fails the build if the minified text is not one async function expression.
if (typeof new Function(`return (${work})`)() !== 'function' || !/^async\s*function/.test(work)) throw new Error('minified work function is not a function');

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'examples'), { recursive: true });
await esbuild.build({
  entryPoints: [path.join(root, 'web/app.js')],
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  outfile: path.join(out, 'app.js'),
  legalComments: 'none',
  plugins: [{
    name: 'switchyard-work',
    setup(build) {
      build.onResolve({ filter: /^switchyard:work$/ }, () => ({ path: 'work', namespace: 'switchyard' }));
      build.onLoad({ filter: /.*/, namespace: 'switchyard' }, () => ({ contents: `export const WORK_SOURCE = ${JSON.stringify(work)};`, loader: 'js' }));
    },
  }],
});
await esbuild.build({ entryPoints: [path.join(root, 'web/style.css')], minify: true, outfile: path.join(out, 'style.css') });
const html = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8')
  .replace(/\n\s*/g, '\n')
  .replace('id="build"', `id="build" data-built="${builtAt}" data-hash="${builtHash}"`);
if (!html.includes(builtAt)) throw new Error('index.html: missing build stamp placeholder');
fs.writeFileSync(path.join(out, 'index.html'), html);
fs.copyFileSync(path.join(root, 'examples', example), path.join(out, 'examples', example));
fs.copyFileSync(path.join(root, 'web/favicon.svg'), path.join(out, 'favicon.svg'));
fs.writeFileSync(path.join(out, '.nojekyll'), '');
for (const f of ['index.html', 'app.js', 'style.css', 'favicon.svg', `examples/${example}`])
  console.log(`docs/${f}: ${(fs.statSync(path.join(out, f)).size / 1024).toFixed(1)} KiB`);
console.log(`work function: ${(work.length / 1024).toFixed(1)} KiB minified`);
