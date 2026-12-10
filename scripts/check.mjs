import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const requiredFiles = [
  'plugin.json',
  'mcp_config.json',
  'assets/logo.png',
  'assets/cursor-starlight-large.png',
  'assets/cursor-starlight-mini.png',
  'assets/cursor-metrics.json',
  'bin/mcp-server.mjs',
  'dist/studio.html',
  'dist/Antigravity-Starlight-Chrome-Extension.zip',
  'browser-extension/manifest.json',
  'browser-extension/worker.js',
  'browser-extension/page.js',
  'browser-extension/cursor-layer.js',
  'rules/AGENTS.md',
  'skills/starlight-cursor/SKILL.md',
];

for (const rel of requiredFiles) {
  await fs.access(path.join(root, rel));
}

const testRun = spawnSync(process.execPath, ['--test', 'test/*.test.mjs'], {
  cwd: root,
  stdio: 'inherit',
});
if (testRun.status !== 0) process.exit(testRun.status ?? 1);
console.log('All Starlight Cursor checks passed.');
