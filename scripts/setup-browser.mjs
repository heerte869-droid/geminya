import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  EXTENSION_ID,
  NATIVE_HOST_BROWSER,
  NATIVE_HOST_TASKS,
  LINK_RECORD_FILENAME,
} from '../lib/extension-id.js';

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const DEFAULT_DATA_DIR = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'plugin_data',
  'agy-starlight-cursor'
);

export function candidateBrowserDirs() {
  if (process.platform === 'darwin') {
    const appSupport = path.join(os.homedir(), 'Library', 'Application Support');
    return [
      { name: 'Google Chrome', dir: path.join(appSupport, 'Google', 'Chrome') },
      { name: 'Google Chrome Canary', dir: path.join(appSupport, 'Google', 'Chrome Canary') },
      { name: 'Chromium', dir: path.join(appSupport, 'Chromium') },
      { name: 'Brave Browser', dir: path.join(appSupport, 'BraveSoftware', 'Brave-Browser') },
      { name: 'Microsoft Edge', dir: path.join(appSupport, 'Microsoft Edge') },
    ];
  }
  if (process.platform === 'linux') {
    const cfg = path.join(os.homedir(), '.config');
    return [
      { name: 'Google Chrome', dir: path.join(cfg, 'google-chrome') },
      { name: 'Chromium', dir: path.join(cfg, 'chromium') },
    ];
  }
  return [];
}

async function atomicPut(file, bytes, mode, recognize) {
  let existing;
  try {
    const st = await fs.lstat(file);
    if (!st.isFile() || st.uid !== process.getuid()) throw new Error('Foreign host file');
    existing = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (existing === bytes) return;
  if (existing && !recognize(existing)) {
    throw new Error(`Unrelated native host file already exists at ${file}`);
  }
  const tmp = `${file}.${randomUUID()}`;
  await fs.writeFile(tmp, bytes, { flag: 'wx', mode });
  await fs.rename(tmp, file);
}

export async function registerBrowserHost({
  userDataDir,
  dataDir = DEFAULT_DATA_DIR,
  node = process.execPath,
  packageRoot = PACKAGE_ROOT,
}) {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const base = await fs.realpath(userDataDir);
  const resolvedDataDir = await fs.realpath(dataDir);
  if (
    (await fs.stat(base)).uid !== process.getuid() ||
    (await fs.stat(resolvedDataDir)).uid !== process.getuid()
  ) {
    throw new Error('Expected user-owned directories');
  }

  const hostDir = path.join(base, 'NativeMessagingHosts');
  await fs.mkdir(hostDir, { recursive: true, mode: 0o700 });
  if ((await fs.realpath(hostDir)) !== hostDir) throw new Error('Host path redirects');

  const files = ['scripts/browser-host.mjs', 'lib/extension-id.js', 'lib/extension-wire.js'];
  const hash = createHash('sha256');
  const contents = [];
  for (const f of files) {
    const data = await fs.readFile(path.join(packageRoot, f));
    contents.push(data);
    hash.update(data);
  }

  const runtime = path.join(hostDir, '.agy-starlight-' + hash.digest('hex').slice(0, 16));
  await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
  if ((await fs.realpath(runtime)) !== runtime) throw new Error('Redirected runtime directory');

  for (const [i, f] of files.entries()) {
    const target = path.join(runtime, f);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    if ((await fs.realpath(path.dirname(target))) !== path.dirname(target)) {
      throw new Error('Redirected runtime directory');
    }
    try {
      await fs.writeFile(target, contents[i], { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (
        e.code !== 'EEXIST' ||
        !(await fs.lstat(target)).isFile() ||
        !(await fs.readFile(target)).equals(contents[i])
      ) {
        throw e;
      }
    }
  }
  await atomicPut(path.join(runtime, 'package.json'), '{"type":"module"}\n', 0o600, () => true);

  const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
  const nodeEnv =
    process.versions.electron && node === process.execPath
      ? 'export ELECTRON_RUN_AS_NODE=1\n'
      : '';
  const recordPath = path.join(resolvedDataDir, LINK_RECORD_FILENAME);
  const header = '#!/bin/sh\n# Antigravity Starlight Cursor browser host\n';

  const pageLauncher = path.join(hostDir, 'agy-starlight-browser-launcher');
  const pageWrapper =
    header +
    nodeEnv +
    'exec ' +
    [node, path.join(runtime, 'scripts/browser-host.mjs'), recordPath].map(quote).join(' ') +
    ' "$@"\n';

  const taskLauncher = path.join(hostDir, 'agy-starlight-task-launcher');
  const taskWrapper =
    header +
    nodeEnv +
    'exec ' +
    [node, path.join(runtime, 'scripts/browser-host.mjs'), recordPath, '--tasks']
      .map(quote)
      .join(' ') +
    ' "$@"\n';

  await atomicPut(pageLauncher, pageWrapper, 0o700, (v) => v.startsWith(header));
  await atomicPut(taskLauncher, taskWrapper, 0o700, (v) => v.startsWith(header));

  const pageManifestPath = path.join(hostDir, `${NATIVE_HOST_BROWSER}.json`);
  const taskManifestPath = path.join(hostDir, `${NATIVE_HOST_TASKS}.json`);

  await atomicPut(
    pageManifestPath,
    JSON.stringify(
      {
        name: NATIVE_HOST_BROWSER,
        description: 'Antigravity Starlight Cursor shared tab bridge',
        path: pageLauncher,
        type: 'stdio',
        allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
      },
      null,
      2
    ) + '\n',
    0o600,
    (v) => {
      try {
        const old = JSON.parse(v);
        return old.name === NATIVE_HOST_BROWSER;
      } catch {
        return false;
      }
    }
  );

  await atomicPut(
    taskManifestPath,
    JSON.stringify(
      {
        name: NATIVE_HOST_TASKS,
        description: 'Antigravity Starlight Cursor background task launcher',
        path: taskLauncher,
        type: 'stdio',
        allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
      },
      null,
      2
    ) + '\n',
    0o600,
    (v) => {
      try {
        const old = JSON.parse(v);
        return old.name === NATIVE_HOST_TASKS;
      } catch {
        return false;
      }
    }
  );

  return {
    browserManifest: pageManifestPath,
    taskManifest: taskManifestPath,
    extensionId: EXTENSION_ID,
    recordPath,
  };
}

export async function registerAvailableBrowsers({ dataDir = DEFAULT_DATA_DIR } = {}) {
  const registered = [];
  for (const candidate of candidateBrowserDirs()) {
    try {
      const st = await fs.stat(candidate.dir);
      if (!st.isDirectory()) continue;
      const result = await registerBrowserHost({ userDataDir: candidate.dir, dataDir });
      registered.push({ browser: candidate.name, ...result });
    } catch {
      // Browser not installed or unreadable; skip cleanly.
    }
  }
  return registered;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (process.argv[2] !== '--install') {
    throw new Error('Use --install to register the Native Messaging host for installed Chrome browsers');
  }
  let dataDir = DEFAULT_DATA_DIR;
  try {
    const activePointer = path.join(DEFAULT_DATA_DIR, '.active-data-dir');
    const saved = (await fs.readFile(activePointer, 'utf8')).trim();
    const tmpRoot = await fs.realpath(os.tmpdir()).catch(() => os.tmpdir());
    const relTmp = saved ? path.relative(tmpRoot, saved) : '';
    const isTemp =
      (relTmp !== '' && !relTmp.startsWith('..') && !path.isAbsolute(relTmp)) ||
      /^\/(?:private\/)?(?:tmp|var\/folders)\//.test(saved);
    if (saved && path.isAbsolute(saved) && !isTemp) {
      const st = await fs.stat(saved).catch(() => null);
      if (st?.isDirectory()) dataDir = saved;
    }
  } catch {
    // use default
  }
  const results = await registerAvailableBrowsers({ dataDir });
  console.log(JSON.stringify({ installed: results }, null, 2));
}
