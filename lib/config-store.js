import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertLocalEndpoint } from './security.js';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_HELPER_PATH = path.join(
  PLUGIN_ROOT,
  'native',
  'build',
  'Starlight Cursor.app',
  'Contents',
  'MacOS',
  'starlight-helper'
);

export const PERMISSION_MODES = Object.freeze(['standard', 'elevated', 'full']);

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  paused: false,
  mode: 'auto',
  permissionMode: 'standard',
  screenshots: true,
  privateSkyLight: true,
  browserEndpoint: '',
  overlayMode: 'companion',
  cursorVariant: 'large',
  cursorSize: 48,
  cursorHoldMs: 1800,
  reducedMotion: false,
});

export function sanitizeConfig(raw = {}, base = DEFAULT_CONFIG) {
  const next = { ...DEFAULT_CONFIG, ...base };
  if (typeof raw.enabled === 'boolean') next.enabled = raw.enabled;
  if (typeof raw.paused === 'boolean') next.paused = raw.paused;
  if (['auto', 'preserve', 'foreground'].includes(raw.mode)) next.mode = raw.mode;
  if (PERMISSION_MODES.includes(raw.permissionMode)) next.permissionMode = raw.permissionMode;
  if (typeof raw.screenshots === 'boolean') next.screenshots = raw.screenshots;
  if (typeof raw.privateSkyLight === 'boolean') next.privateSkyLight = raw.privateSkyLight;
  if (typeof raw.browserEndpoint === 'string') {
    const trimmed = raw.browserEndpoint.trim();
    if (!trimmed) {
      next.browserEndpoint = '';
    } else {
      assertLocalEndpoint(trimmed);
      next.browserEndpoint = trimmed;
    }
  }
  if (['companion', 'clean', 'hidden'].includes(raw.overlayMode)) {
    next.overlayMode = raw.overlayMode;
  }
  if (['large', 'mini'].includes(raw.cursorVariant)) {
    next.cursorVariant = raw.cursorVariant;
  }
  if (raw.cursorSize !== undefined) {
    const n = Number(raw.cursorSize);
    if (Number.isFinite(n)) next.cursorSize = Math.round(Math.max(20, Math.min(128, n)));
  }
  if (raw.cursorHoldMs !== undefined) {
    const n = Number(raw.cursorHoldMs);
    if (Number.isFinite(n)) next.cursorHoldMs = Math.round(Math.max(300, Math.min(5000, n)));
  }
  if (typeof raw.reducedMotion === 'boolean') next.reducedMotion = raw.reducedMotion;
  return next;
}

export class ConfigStore {
  #dir;
  #file;
  #config = { ...DEFAULT_CONFIG };
  #loaded = false;
  #writeChain = Promise.resolve();

  constructor(dataDir) {
    this.#dir =
      dataDir ||
      path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-starlight-cursor');
    this.#file = path.join(this.#dir, 'config.json');
  }

  get dataDir() {
    return this.#dir;
  }

  get loaded() {
    return this.#loaded;
  }

  get current() {
    return { ...this.#config };
  }

  async load() {
    await this.#writeChain.catch(() => {});
    await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
    try {
      const text = await fs.readFile(this.#file, 'utf8');
      this.#config = sanitizeConfig(JSON.parse(text), DEFAULT_CONFIG);
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.#config = { ...DEFAULT_CONFIG };
      }
    }
    this.#loaded = true;
    return this.current;
  }

  async update(patch) {
    if (!this.#loaded) await this.load();
    const next = sanitizeConfig(patch, this.#config);
    this.#config = next;
    const write = async () => {
      await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.#file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        await fs.rename(tmp, this.#file);
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    };
    this.#writeChain = this.#writeChain.catch(() => {}).then(write);
    await this.#writeChain;
    return this.current;
  }

  appearance() {
    const c = this.#config;
    return {
      mode: c.overlayMode,
      variant: c.cursorVariant,
      size: c.cursorSize,
      hold: c.cursorHoldMs,
      holdMs: c.cursorHoldMs,
      reducedMotion: c.reducedMotion,
    };
  }
}
