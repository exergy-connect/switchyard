/** @file load.js  Read and validate an instance file (Node only; instance.js stays browser-safe). */
import fs from 'node:fs';
import { validate } from './instance.js';

export function load(file) {
  return validate(JSON.parse(fs.readFileSync(file, 'utf8')));
}
