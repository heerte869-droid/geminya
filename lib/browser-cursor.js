import { readFile } from 'node:fs/promises';
import { hotspotForVariant } from './cursor-metrics.js';

const assets = new Map();

function imageURL(variant) {
  const file = variant === 'mini' ? 'cursor-mini.png' : 'cursor-large.png';
  if (!assets.has(file)) {
    assets.set(
      file,
      readFile(new URL('../browser-extension/' + file, import.meta.url)).then(
        (data) => 'data:image/png;base64,' + data.toString('base64')
      )
    );
  }
  return assets.get(file);
}

// Runs inside the approved browser document to display the Starlight Cursor.
async function createMarker({ origin, url, hotspotX, hotspotY }) {
  if (location.origin !== origin) return null;
  const image = new Image();
  image.alt = '';
  image.src = url;
  let timer;
  try {
    await Promise.race([
      image.decode(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('image timeout')), 600);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }

  const host = document.createElement('div');
  host.setAttribute('data-starlight-ai-pointer', '');
  host.setAttribute('aria-hidden', 'true');
  host.inert = true;
  host.style.cssText =
    'all:initial!important;position:fixed!important;top:0!important;left:0!important;pointer-events:none!important;z-index:2147483647!important;margin:0!important;padding:0!important;border:0!important;';
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; }
    .wrap { position: relative; width: 100%; height: 100%; pointer-events: none; user-select: none; }
    img { display: block; width: 100%; height: 100%; pointer-events: none; user-select: none; filter: drop-shadow(0 2px 6px rgba(27,20,69,0.28)); }
    .pulse {
      position: absolute; width: 22px; height: 22px; margin: -11px 0 0 -11px;
      border-radius: 999px; border: 2px solid #8b6dff;
      box-shadow: 0 0 10px rgba(139,109,255,0.55);
      opacity: 0; pointer-events: none;
    }
    @keyframes starlightPulse {
      0% { transform: scale(0.35); opacity: 0.9; }
      100% { transform: scale(1.9); opacity: 0; }
    }
    .pulse.active { animation: starlightPulse 360ms cubic-bezier(.22,1,.36,1) forwards; }
  `;
  const wrap = document.createElement('div');
  wrap.className = 'wrap';
  const pulse = document.createElement('div');
  pulse.className = 'pulse';
  pulse.style.left = hotspotX * 100 + '%';
  pulse.style.top = hotspotY * 100 + '%';
  wrap.append(pulse, image);
  shadow.append(style, wrap);

  let expiry;
  let removeListeners = () => {};
  let placementEpoch = 0;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');

  function disarm() {
    removeListeners();
    removeListeners = () => {};
  }
  function stopMotion() {
    host.style.setProperty('transition', 'none', 'important');
  }
  function triggerPulse(reducedMotion) {
    if (reducedMotion || reduced.matches) return;
    pulse.classList.remove('active');
    void pulse.offsetWidth;
    pulse.classList.add('active');
  }
  function hide() {
    placementEpoch++;
    disarm();
    clearTimeout(expiry);
    stopMotion();
    host.remove();
    document.removeEventListener('visibilitychange', hide);
    window.removeEventListener('resize', hide);
    window.removeEventListener('scroll', hide, true);
    reduced.removeEventListener('change', stopMotion);
  }

  return {
    async arm({ node, action, point, size, hold, reducedMotion, origin: expected }) {
      disarm();
      clearTimeout(expiry);
      if (document.hidden || location.origin !== expected || (node && !node.isConnected)) {
        hide();
        return false;
      }
      const parent = node?.closest('dialog[open]') || document.fullscreenElement || document.documentElement;
      if (host.isConnected && host.parentElement !== parent) hide();

      const place = (x, y, animate = true) => {
        if (
          !Number.isFinite(x) ||
          !Number.isFinite(y) ||
          x < 0 ||
          y < 0 ||
          x >= innerWidth ||
          y >= innerHeight ||
          document.hidden
        ) {
          hide();
          return null;
        }
        const left = x - size * hotspotX;
        const top = y - size * hotspotY;
        let duration = 0;
        if (animate && host.isConnected && !reducedMotion && !reduced.matches) {
          const previous = host.getBoundingClientRect();
          const d = Math.hypot(left - previous.left, top - previous.top);
          if (d >= 4) duration = Math.min(225, Math.max(115, 95 + d * 0.25));
        }
        host.style.setProperty('width', size + 'px', 'important');
        host.style.setProperty('height', size + 'px', 'important');
        host.style.setProperty(
          'transition',
          duration ? 'transform ' + duration + 'ms cubic-bezier(.333,0,.667,1)' : 'none',
          'important'
        );
        host.style.setProperty('transform', `translate3d(${left}px,${top}px,0)`, 'important');
        if (!host.isConnected) {
          parent.append(host);
          document.addEventListener('visibilitychange', hide);
          window.addEventListener('resize', hide);
          window.addEventListener('scroll', hide, true);
          reduced.addEventListener('change', stopMotion);
        }
        clearTimeout(expiry);
        expiry = setTimeout(hide, hold);
        return { epoch: ++placementEpoch, left, top, duration };
      };

      const arrived = (move) =>
        move &&
        new Promise((resolve) => {
          let raf = 0;
          let timeoutId = 0;
          let finished = false;
          const valid = () =>
            move.epoch === placementEpoch &&
            host.isConnected &&
            !document.hidden &&
            location.origin === expected;
          const atTarget = () => {
            if (!valid()) return false;
            const r = host.getBoundingClientRect();
            return Math.hypot(r.left - move.left, r.top - move.top) <= 0.75;
          };
          const finish = (value) => {
            if (finished) return;
            finished = true;
            cancelAnimationFrame(raf);
            clearTimeout(timeoutId);
            document.removeEventListener('visibilitychange', visibilityChanged);
            resolve(value);
          };
          const visibilityChanged = () => {
            if (document.hidden) finish(false);
          };
          const tick = () => {
            if (!valid()) {
              finish(false);
              return;
            }
            if (atTarget()) {
              raf = requestAnimationFrame(() => finish(atTarget()));
            } else {
              raf = requestAnimationFrame(tick);
            }
          };
          document.addEventListener('visibilitychange', visibilityChanged);
          timeoutId = setTimeout(() => {
            if (!valid()) {
              finish(false);
              return;
            }
            cancelAnimationFrame(raf);
            stopMotion();
            if (!atTarget()) {
              hide();
              finish(false);
              return;
            }
            raf = requestAnimationFrame(() => finish(atTarget()));
            timeoutId = setTimeout(() => finish(atTarget()), 45);
          }, Math.min(300, move.duration + 65));
          raf = requestAnimationFrame(tick);
        });

      const r = node?.getBoundingClientRect();
      let destination = point;
      if (r) {
        const l = Math.max(0, r.left);
        const t = Math.max(0, r.top);
        const right = Math.min(innerWidth, r.right);
        const bottom = Math.min(innerHeight, r.bottom);
        if (right - l >= 2 && bottom - t >= 2) {
          const x = (l + right) / 2;
          const y = (t + bottom) / 2;
          const hit = document.elementFromPoint(x, y);
          if (hit && (hit === node || node.contains(hit))) destination = { x, y };
        }
      }

      if (destination) {
        const smooth = !reducedMotion && !reduced.matches && action !== 'press';
        const move = place(destination.x, destination.y, smooth);
        if (smooth) await arrived(move);
        if (['click', 'doubleClick', 'rightClick'].includes(action)) {
          triggerPulse(reducedMotion);
        }
      } else {
        hide();
      }

      if (document.hidden || location.origin !== expected || (node && !node.isConnected)) {
        hide();
        return false;
      }

      if (['click', 'doubleClick', 'rightClick', 'hover', 'drag'].includes(action)) {
        const type = action === 'hover' ? 'pointermove' : 'pointerdown';
        let dragging = false;
        const dragMove = (e) => {
          if (dragging && e.isTrusted) place(e.clientX, e.clientY, false);
        };
        const dragEnd = () => {
          dragging = false;
          disarm();
        };
        const listener = (e) => {
          if (
            !e.isTrusted ||
            (node && !e.composedPath().includes(node)) ||
            (!node &&
              (!point || Math.abs(e.clientX - point.x) > 2 || Math.abs(e.clientY - point.y) > 2))
          ) {
            return;
          }
          place(e.clientX, e.clientY, false);
          if (action === 'drag') {
            dragging = true;
            window.removeEventListener(type, listener, true);
          } else {
            disarm();
          }
        };
        window.addEventListener(type, listener, true);
        if (action === 'drag') {
          window.addEventListener('pointermove', dragMove, true);
          window.addEventListener('pointerup', dragEnd, true);
        }
        removeListeners = () => {
          window.removeEventListener(type, listener, true);
          window.removeEventListener('pointermove', dragMove, true);
          window.removeEventListener('pointerup', dragEnd, true);
        };
        if (!destination) {
          clearTimeout(expiry);
          expiry = setTimeout(hide, 3200);
        }
      } else if (!destination) {
        hide();
        return false;
      }
      return true;
    },
    disarm,
    hide,
  };
}

export class BrowserCursor {
  #entry;
  #epoch = 0;

  async arm(page, element, args, pref, signal) {
    if (!pref || pref.mode === 'hidden') {
      await this.clear();
      return false;
    }
    const frame = element?.frame ?? page.mainFrame();
    const url = frame.url();
    const origin = new URL(url).origin;
    if (origin !== new URL(page.url()).origin) return false;
    const variant = pref.variant === 'mini' ? 'mini' : 'large';
    if (
      this.#entry &&
      (this.#entry.variant !== variant || this.#entry.frame !== frame || this.#entry.url !== url)
    ) {
      await this.clear();
    }
    const epoch = this.#epoch;
    try {
      if (!this.#entry) {
        const hs = hotspotForVariant(variant);
        const handle = await frame.evaluateHandle(createMarker, {
          origin,
          url: await imageURL(variant),
          hotspotX: hs.hotspotX,
          hotspotY: hs.hotspotY,
        });
        if (signal?.aborted || epoch !== this.#epoch) {
          await handle.dispose();
          return false;
        }
        this.#entry = { handle, frame, url, variant };
      }
      const parameters = {
        node: element?.handle ?? null,
        action: args.action,
        point: args.x === undefined ? null : { x: args.x, y: args.y },
        size: Math.max(20, Math.min(128, pref.size ?? 48)),
        hold:
          pref.mode === 'companion'
            ? 15000
            : Math.max(300, Math.min(5000, pref.hold ?? pref.holdMs ?? 1800)),
        reducedMotion: pref.reducedMotion === true,
        origin,
      };
      const armed = await this.#entry.handle.evaluate((r, p) => r?.arm(p) ?? false, parameters);
      if (signal?.aborted || epoch !== this.#epoch) {
        await this.clear();
        return false;
      }
      return armed;
    } catch {
      await this.clear();
      return false;
    }
  }

  async settled() {
    await this.#entry?.handle.evaluate((r) => r?.disarm()).catch(() => {});
  }

  async clear() {
    this.#epoch++;
    const entry = this.#entry;
    this.#entry = undefined;
    if (entry) {
      await entry.handle.evaluate((r) => r?.hide()).catch(() => {});
      await entry.handle.dispose().catch(() => {});
    }
  }
}
