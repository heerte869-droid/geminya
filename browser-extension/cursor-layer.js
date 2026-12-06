// Installed in the selected document's isolated world. Draws only the inert Starlight AI cursor.
// Uses GPU-composited Web Animations API (120Hz ProMotion) with zero main-thread layout polling during glide.
(() => {
  const NAME = '__agyStarlightCursor';
  if (globalThis[NAME]) return globalThis[NAME].info();

  const bitmaps = new Map();
  const generations = new Map();
  let requested = null;
  let state = null;
  let host = null;
  let canvas = null;
  let tag = null;
  let ripple = null;
  let anchor = null;
  let resize = null;
  let raf = 0;
  let tick = 0;
  let hideTimer = 0;
  let remaining = 0;
  let visibleSince = null;
  let actionUntil = 0;
  let action = false;
  let position = null;
  let actionPoint = null;
  let arrivalSerial = 0;
  let captureHidden = false;
  let activeAnim = null;
  let activeCurve = null;
  let gliding = false;

  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const css = (el, props) => {
    for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v, 'important');
  };
  const visible = () => state?.active && !document.hidden && !captureHidden;

  function cancelAnim() {
    if (activeAnim) {
      try {
        activeAnim.cancel();
      } catch {}
      activeAnim = null;
    }
    activeCurve = null;
    gliding = false;
  }

  function currentLogicalPos() {
    if (activeAnim && activeCurve && typeof activeAnim.currentTime === 'number') {
      const dur = activeCurve.duration || 1;
      const u = Math.max(0, Math.min(1, activeAnim.currentTime / dur));
      // Approximate cubic-bezier(0.22, 1, 0.36, 1) ease-out for mid-flight retargeting without DOM layout read
      const t = 1 - Math.pow(1 - u, 3);
      const mt = 1 - t;
      const x = mt * mt * activeCurve.sx + 2 * mt * t * activeCurve.cx + t * t * activeCurve.ex;
      const y = mt * mt * activeCurve.sy + 2 * mt * t * activeCurve.cy + t * t * activeCurve.ey;
      return { x, y };
    }
    return position ? { x: position.x, y: position.y } : null;
  }

  function buildCurveKeyframes(sx, sy, ex, ey) {
    const dx = ex - sx;
    const dy = ey - sy;
    const dist = Math.hypot(dx, dy);
    // Subtle human-like quadratic Bezier arc (max 16px perpendicular bend, zero overshoot)
    const bend = dist >= 28 ? Math.min(16, dist * 0.085) * (dx >= 0 ? -1 : 1) : 0;
    const nx = dist > 0 ? -dy / dist : 0;
    const ny = dist > 0 ? dx / dist : 0;
    const cx = (sx + ex) / 2 + nx * bend;
    const cy = (sy + ey) / 2 + ny * bend;
    const maxTilt = dist >= 40 ? Math.max(-5, Math.min(5, dx * 0.012)) : 0;

    const steps = 24;
    const frames = [];
    for (let i = 0; i <= steps; i++) {
      const u = i / steps;
      // Silky blended ease-in-out + smooth settle so acceleration & landing never jerk
      const quadIO = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
      const cubicOut = 1 - Math.pow(1 - u, 3);
      const t = 0.62 * quadIO + 0.38 * cubicOut;
      const mt = 1 - t;
      const x = mt * mt * sx + 2 * mt * t * cx + t * t * ex;
      const y = mt * mt * sy + 2 * mt * t * cy + t * t * ey;
      const tilt = Math.sin(u * Math.PI) * maxTilt;
      frames.push({
        transform: `translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,0) rotate(${tilt.toFixed(2)}deg)`,
        offset: u,
      });
    }
    return { frames, cx, cy, dist };
  }

  function unmount() {
    cancelAnim();
    position = null;
    arrivalSerial++;
    if (host?.matches(':popover-open')) {
      try {
        host.hidePopover();
      } catch {}
    }
    host?.remove();
    host = null;
    canvas = null;
    tag = null;
    ripple = null;
  }

  function stopTimers() {
    clearInterval(tick);
    tick = 0;
    clearTimeout(hideTimer);
    hideTimer = 0;
    cancelAnimationFrame(raf);
    raf = 0;
  }

  function clear() {
    stopTimers();
    cancelAnim();
    resize?.disconnect();
    resize = null;
    anchor = null;
    actionPoint = null;
    action = false;
    visibleSince = null;
    remaining = 0;
    captureHidden = false;
    window.removeEventListener('scroll', queue, true);
    window.removeEventListener('resize', queue);
    document.removeEventListener('fullscreenchange', fullscreen);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', clear);
    unmount();
    state = null;
    delete globalThis.__agyStarlightMarker;
  }

  function disarm(key, epoch) {
    generations.set(key, Math.max(generations.get(key) ?? -1, epoch));
    if (state?.key === key && state.epoch <= epoch) clear();
  }

  function rect(el) {
    if (!el?.isConnected) return null;
    const r = el.getBoundingClientRect();
    const left = Math.max(0, r.left);
    const top = Math.max(0, r.top);
    const right = Math.min(innerWidth, r.right);
    const bottom = Math.min(innerHeight, r.bottom);
    return right - left >= 2 && bottom - top >= 2
      ? { left, top, right, bottom, w: right - left, h: bottom - top }
      : null;
  }

  function watchAnchor(el) {
    if (anchor === el) return;
    resize?.disconnect();
    anchor = el;
    if (el) {
      resize ??= new ResizeObserver(queue);
      resize.observe(el);
    }
  }

  function player() {
    let best = null;
    let area = 0;
    for (const v of document.querySelectorAll('video')) {
      const r = rect(v);
      if (r && r.w * r.h > area) {
        best = v;
        area = r.w * r.h;
      }
    }
    return best;
  }

  function mount() {
    if (host?.isConnected) return;
    unmount();
    host = document.createElement('div');
    host.inert = true;
    host.setAttribute('aria-hidden', 'true');
    host.setAttribute('data-starlight-ai-pointer', '');
    css(host, {
      all: 'initial',
      position: 'fixed',
      left: '0px',
      top: '0px',
      'pointer-events': 'none',
      'z-index': '2147483647',
      margin: '0',
      padding: '0',
      border: '0',
      background: 'transparent',
      overflow: 'visible',
      inset: 'auto',
      transform: 'translate3d(-999px,-999px,0)',
      'transform-origin': '8% 8%',
      opacity: '1',
      'will-change': 'transform',
      contain: 'layout style',
    });
    if (typeof host.showPopover === 'function') host.setAttribute('popover', 'manual');

    ripple = document.createElement('div');
    ripple.inert = true;
    ripple.setAttribute('aria-hidden', 'true');
    css(ripple, {
      all: 'initial',
      position: 'absolute',
      width: '28px',
      height: '28px',
      'margin-left': '-14px',
      'margin-top': '-14px',
      'border-radius': '999px',
      border: '2.5px solid #7c5cff',
      'box-shadow': '0 0 14px rgba(124,92,255,0.78), inset 0 0 6px rgba(255,209,102,0.55)',
      opacity: '0',
      transform: 'scale(0.3)',
      'pointer-events': 'none',
      'will-change': 'transform, opacity',
    });

    canvas = document.createElement('canvas');
    canvas.inert = true;
    canvas.setAttribute('aria-hidden', 'true');
    css(canvas, {
      all: 'initial',
      display: 'block',
      width: '100%',
      height: '100%',
      'pointer-events': 'none',
      'transform-origin': '8% 8%',
      'will-change': 'transform',
      filter: 'drop-shadow(0 2px 6px rgba(27,20,69,0.28))',
    });

    tag = document.createElement('span');
    tag.textContent = 'AGY';
    css(tag, {
      all: 'initial',
      position: 'absolute',
      left: '56%',
      top: '-2px',
      font: '600 9px/14px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif',
      'letter-spacing': '0.04em',
      color: '#ffffff',
      background: 'linear-gradient(135deg, #6d4aff 0%, #9b6dff 100%)',
      border: '1px solid rgba(255,255,255,0.35)',
      'box-shadow': '0 2px 6px rgba(42,27,102,0.35)',
      'border-radius': '6px',
      padding: '0 4px',
      'pointer-events': 'none',
    });

    host.append(ripple, canvas, tag);
    document.documentElement.append(host);
    globalThis.__agyStarlightMarker = canvas;
    paint();
  }

  function paint() {
    const bitmap = bitmaps.get(state?.variant);
    if (!canvas || !bitmap) return;
    const size = state.size;
    const density = Math.min(3, Math.max(1, devicePixelRatio || 1));
    canvas.width = canvas.height = Math.ceil(size * density);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    css(host, { width: size + 'px', height: size + 'px' });
    const hxPct = (state.hotspotX ?? 0.08) * 100 + '%';
    const hyPct = (state.hotspotY ?? 0.08) * 100 + '%';
    css(canvas, { 'transform-origin': `${hxPct} ${hyPct}` });
    if (ripple) {
      css(ripple, {
        left: hxPct,
        top: hyPct,
      });
    }
  }

  function triggerRipple() {
    if (!visible() || state?.reducedMotion || reduce.matches) return;
    if (ripple && typeof ripple.animate === 'function') {
      try {
        ripple.animate(
          [
            { transform: 'scale(0.32)', opacity: 0.92 },
            { transform: 'scale(1.9)', opacity: 0 },
          ],
          { duration: 320, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'none' }
        );
      } catch {}
    }
    if (canvas && typeof canvas.animate === 'function') {
      try {
        canvas.animate(
          [
            { transform: 'scale(1)' },
            { transform: 'scale(0.87)', offset: 0.35 },
            { transform: 'scale(1.04)', offset: 0.75 },
            { transform: 'scale(1)' },
          ],
          { duration: 145, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'none' }
        );
      } catch {}
    }
  }

  function conceal() {
    cancelAnim();
    if (!host) return;
    position = null;
    if (host.matches(':popover-open')) {
      try {
        host.hidePopover();
      } catch {}
    }
    css(host, { display: 'none' });
  }

  function moveHostTo(x, y, park, animateMove) {
    const startPos = currentLogicalPos();
    cancelAnim();
    css(host, { display: 'block', left: '0px', top: '0px' });
    if (host.hasAttribute('popover') && !host.matches(':popover-open')) {
      try {
        host.showPopover();
      } catch {}
    }

    const canAnimate =
      animateMove &&
      visible() &&
      !state.reducedMotion &&
      !reduce.matches &&
      typeof host.animate === 'function';

    if (canAnimate && startPos) {
      const dist = Math.hypot(x - startPos.x, y - startPos.y);
      if (dist >= 3) {
        const duration = park
          ? Math.min(310, Math.max(185, 145 + dist * 0.25))
          : Math.min(350, Math.max(195, 152 + dist * 0.28));
        const { frames, cx, cy } = buildCurveKeyframes(startPos.x, startPos.y, x, y);
        const anim = host.animate(frames, {
          duration,
          easing: 'linear',
          fill: 'forwards',
        });
        activeAnim = anim;
        activeCurve = { sx: startPos.x, sy: startPos.y, cx, cy, ex: x, ey: y, duration };
        gliding = true;
        anim.onfinish = () => {
          if (activeAnim === anim) {
            try {
              if (typeof anim.commitStyles === 'function') anim.commitStyles();
            } catch {}
            css(host, { transform: `translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,0)` });
            try {
              anim.cancel();
            } catch {}
            activeAnim = null;
            activeCurve = null;
            gliding = false;
          }
        };
        anim.oncancel = () => {
          if (activeAnim === anim) {
            activeAnim = null;
            activeCurve = null;
            gliding = false;
          }
        };
        position = { x, y, park };
        return anim;
      }
    }

    // First appearance or instant mode: place cleanly with gentle entrance pop if animated
    css(host, { transform: `translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,0)` });
    if (canAnimate && !startPos) {
      try {
        const enter = host.animate(
          [
            { transform: `translate3d(${(x - 18).toFixed(2)}px,${(y - 12).toFixed(2)}px,0) scale(0.86)`, opacity: 0.2 },
            { transform: `translate3d(${x.toFixed(2)}px,${y.toFixed(2)}px,0) scale(1)`, opacity: 1 },
          ],
          { duration: 150, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'none' }
        );
        activeAnim = enter;
        gliding = true;
        enter.onfinish = () => {
          if (activeAnim === enter) {
            activeAnim = null;
            gliding = false;
          }
        };
        enter.oncancel = () => {
          if (activeAnim === enter) {
            activeAnim = null;
            gliding = false;
          }
        };
        position = { x, y, park };
        return enter;
      } catch {}
    }

    position = { x, y, park };
    return null;
  }

  function render(move = false) {
    if (!state || state.url !== location.href || !document.documentElement || captureHidden) {
      conceal();
      return null;
    }
    // Never interrupt an active compositor glide during passive companion ticks
    if (!move && gliding) return activeAnim;

    let box = rect(anchor);
    let park = false;
    if (state.mode === 'companion' && anchor?.tagName === 'VIDEO' && performance.now() > actionUntil) {
      action = false;
      actionPoint = null;
    }
    const at = action && actionPoint;
    if (at && (at.x < 0 || at.y < 0 || at.x >= innerWidth || at.y >= innerHeight)) {
      conceal();
      return null;
    }
    if (state.mode === 'companion' && !at) {
      const v = player();
      if (v) {
        watchAnchor(v);
        box = rect(v);
        park = true;
      } else if (!box || !action) {
        const focus = document.activeElement;
        const heading = [
          ...document.querySelectorAll('h1,input[type=search],input[placeholder],main h2'),
        ].find((el) => el.type !== 'password' && rect(el));
        const resting =
          focus?.matches('button,a[href],input[type=search]') && rect(focus) ? focus : heading;
        watchAnchor(resting || null);
        box = rect(resting);
        park = true;
      }
    }
    if (!at && (!box || state.mode === 'clean')) {
      conceal();
      return null;
    }
    mount();
    if (!canvas) return null;
    const { size } = state;
    const hsX = state.hotspotX ?? state.hotspot ?? 0.08;
    const hsY = state.hotspotY ?? state.hotspot ?? 0.08;
    let x = (at ? at.x : box.left + box.w / 2) - size * hsX;
    let y = (at ? at.y : box.top + box.h / 2) - size * hsY;
    if (park) {
      x = Math.max(box.left + 3, box.right - size - 10);
      y =
        anchor?.tagName === 'VIDEO'
          ? Math.max(box.top + 4, box.bottom - size - 50)
          : box.top + Math.max(0, (box.h - size) / 2);
      x = Math.max(0, Math.min(x, innerWidth - size));
      y = Math.max(0, Math.min(y, innerHeight - size));
    }
    if (!position || Math.hypot(position.x - x, position.y - y) >= 0.5 || position.park !== park) {
      return moveHostTo(x, y, park, move || position?.park !== park);
    }
    return null;
  }

  function queue() {
    if (!raf && visible() && !gliding) {
      raf = requestAnimationFrame(() => {
        raf = 0;
        render(false);
      });
    }
  }

  function fullscreen() {
    unmount();
    render(false);
  }

  function onVisibility() {
    if (!state) return;
    if (visibleSince !== null && state.mode === 'clean') {
      remaining -= performance.now() - visibleSince;
    }
    visibleSince = null;
    stopTimers();
    if (!visible()) {
      cancelAnim();
      position = null;
      render(false);
      return;
    }
    if (state.mode === 'clean' && action) {
      if (remaining <= 0) {
        action = false;
        conceal();
        return;
      }
      visibleSince = performance.now();
      hideTimer = setTimeout(() => {
        action = false;
        visibleSince = null;
        conceal();
      }, remaining);
    }
    render(action);
    if (state.mode === 'companion') tick = setInterval(() => render(false), 500);
  }

  async function bind(p) {
    if (location.href !== p.url || p.epoch <= (generations.get(p.key) ?? -1)) return false;
    if (requested?.key === p.key && requested.epoch > p.epoch) return false;
    requested = { key: p.key, epoch: p.epoch, url: p.url };
    if (!bitmaps.has(p.variant)) {
      if (!p.data) return false;
      const bytes = Uint8Array.from(atob(p.data.split(',')[1]), (c) => c.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      if (!bitmaps.has(p.variant)) bitmaps.set(p.variant, image);
      else image.close();
    }
    if (location.href !== p.url || p.epoch <= (generations.get(p.key) ?? -1)) return false;
    if (requested.key !== p.key || requested.epoch !== p.epoch || requested.url !== p.url) {
      return false;
    }
    const same = state?.key === p.key && state.url === p.url;
    const repaint = !same || state.size !== p.size || state.variant !== p.variant;
    if (!same) clear();
    state = { ...p };
    delete state.data;
    if (state.reducedMotion) cancelAnim();
    window.addEventListener('resize', queue);
    window.addEventListener('scroll', queue, true);
    document.addEventListener('fullscreenchange', fullscreen);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', clear, { once: true });
    if (repaint) paint();
    onVisibility();
    return true;
  }

  function point(el, key, withRipple = false) {
    if (!state || state.key !== key || state.url !== location.href) return null;
    arrivalSerial++;
    const box = rect(el);
    actionPoint = box ? { x: box.left + box.w / 2, y: box.top + box.h / 2 } : null;
    watchAnchor(el);
    action = !!actionPoint;
    actionUntil = performance.now() + 1100;
    remaining = state.hold;
    visibleSince = null;
    stopTimers();
    if (!visible()) {
      cancelAnim();
      position = null;
      render(false);
      return null;
    }
    if (state.mode === 'clean' && action) {
      visibleSince = performance.now();
      hideTimer = setTimeout(() => {
        action = false;
        visibleSince = null;
        conceal();
      }, remaining);
    }
    const anim = render(true);
    if (state.mode === 'companion') tick = setInterval(() => render(false), 500);
    if (withRipple) triggerRipple();
    return anim;
  }

  async function arrive(el, key, withRipple = false) {
    const anim = point(el, key, false);
    if (
      !visible() ||
      state?.reducedMotion ||
      reduce.matches ||
      !actionPoint ||
      !host?.isConnected ||
      !position ||
      anchor !== el
    ) {
      if (withRipple) triggerRipple();
      return false;
    }
    const serial = arrivalSerial;
    const valid = () =>
      serial === arrivalSerial &&
      visible() &&
      state?.key === key &&
      state.url === location.href &&
      host?.isConnected &&
      el.isConnected &&
      anchor === el;

    if (anim) {
      let timer = 0;
      try {
        await Promise.race([
          anim.finished.catch(() => {}),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 420);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (!valid()) return false;
      if (activeAnim === anim) {
        css(host, { transform: `translate3d(${position.x.toFixed(2)}px,${position.y.toFixed(2)}px,0)` });
        cancelAnim();
      }
    }
    if (!valid()) return false;
    if (withRipple) triggerRipple();
    return true;
  }

  function setCaptureHidden(hidden) {
    captureHidden = hidden === true;
    onVisibility();
  }

  reduce.addEventListener('change', () => {
    cancelAnim();
  });

  function setActive(key, active) {
    if (state?.key === key && state.active !== active) {
      state.active = active;
      onVisibility();
    }
  }

  const api = {
    bind,
    point,
    arrive,
    triggerRipple,
    setCaptureHidden,
    setActive,
    disarm,
    info: () => ({ cached: [...bitmaps.keys()], engine: 'waapi-120hz' }),
  };
  globalThis[NAME] = api;
  return api.info();
})();
