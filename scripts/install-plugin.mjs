import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { registerAvailableBrowsers } from './setup-browser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_NAME = 'geminya';
const DEST = path.join(os.homedir(), '.gemini', 'config', 'plugins', PLUGIN_NAME);
const DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);

const ITEMS = [
  'plugin.json',
  'mcp_config.json',
  'package.json',
  'README.md',
  'THIRD_PARTY_NOTICES.md',
  'assets',
  'bin',
  'browser-extension',
  'dist',
  'docs',
  'lib',
  'native',
  'node_modules',
  'rules',
  'scripts',
  'skills',
  'ui',
];

await fs.mkdir(DEST, { recursive: true });
for (const item of ITEMS) {
  const src = path.join(ROOT, item);
  const dst = path.join(DEST, item);
  try {
    await fs.access(src);
  } catch {
    continue;
  }
  await fs.rm(dst, { recursive: true, force: true });
  await fs.cp(src, dst, { recursive: true });
}

await fs.chmod(path.join(DEST, 'bin', 'mcp-server.mjs'), 0o755);
await fs
  .chmod(path.join(DEST, 'native', 'build', 'Starlight Cursor.app', 'Contents', 'MacOS', 'starlight-helper'), 0o755)
  .catch(() => {});
const registered = await registerAvailableBrowsers({ dataDir: DATA_DIR });

console.log(`Installed Geminya plugin to: ${DEST}`);
console.log(`Unpacked Chrome extension dir: ${path.join(DEST, 'browser-extension')}`);
console.log(`Registered Native Messaging hosts: ${registered.map((r) => r.browser).join(', ') || 'none detected'}`);
