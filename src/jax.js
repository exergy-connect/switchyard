/**
 * @file    jax.js
 *          Load jax-js and start a device.
 *
 * jax-js comes from JAX_JS, a checkout built with jax-native's hooks (jax-native's scripts/jax-js.sh), else the
 * installed @jax-js/jax. The jax-native devices (ptx, opencl, rk3588) come from JAX_NATIVE, a jax-native checkout
 * with its addons built, else the installed @jax-native/<device>.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const NATIVE = ['ptx', 'opencl', 'rk3588'];

export async function loadJax(device) {
  const spec = process.env.JAX_JS ? pathToFileURL(path.resolve(process.env.JAX_JS, 'dist', 'index.js')).href : '@jax-js/jax';
  const jax = await import(spec);
  if (NATIVE.includes(device)) {
    const pkg = process.env.JAX_NATIVE
      ? pathToFileURL(path.resolve(process.env.JAX_NATIVE, 'packages', device, 'src', 'index.js')).href
      : `@jax-native/${device}`;
    const { register } = await import(pkg);
    register(jax);
  }
  const devices = await jax.init(device);
  if (!devices.includes(device)) throw new Error(`device ${device} is not available (have ${devices.join(', ')})`);
  jax.defaultDevice(device);
  return jax;
}
