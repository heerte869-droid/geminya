import { mkdir, rm, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extDir = path.join(root, 'browser-extension');
const distDir = path.join(root, 'dist');
const outZip = path.join(distDir, 'Antigravity-Starlight-Chrome-Extension.zip');

await mkdir(distDir, { recursive: true });
await rm(outZip, { force: true });

const res = spawnSync('/usr/bin/zip', ['-r', '-q', outZip, '.'], {
  cwd: extDir,
  stdio: 'inherit',
});
if (res.error) throw res.error;
if (res.status !== 0) throw new Error(`zip exited ${res.status}`);

const info = await stat(outZip);
console.log(`Packaged Chrome extension: ${path.relative(root, outZip)} (${info.size} bytes)`);
