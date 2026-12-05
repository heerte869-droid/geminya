// Installed in the selected document's isolated world. Draws only the inert Starlight AI cursor.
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
  let rippleTimer = 0;
  let remaining = 0;
  let visibleSince = null;
  let actionUntil = 0;
  let action = false;
  let position = null;
  let actionPoint = null;
  let arrivalSerial = 0;
  let captureHidden = false;

  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const css = (el, props) => {
    for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v, 'important');
  };
  const visible = () => state?.active && !document.hidden && !captureHidden;

  function unmount() {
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
    clearTimeout(rippleTimer);
    rippleTimer = 0;
    cancelAnimationFrame(raf);
    raf = 0;
  }

  function clear() {
    stopTimers();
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
      'pointer-events': 'none',
      'z-index': '2147483647',
      margin: '0',
      padding: '0',
      border: '0',
      background: 'transparent',
      overflow: 'visible',
      inset: 'auto',
      transform: 'none',
      opacity: '1',
      'will-change': 'transform',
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
      'box-shadow': '0 0 14px rgba(124,92,255,0.75), inset 0 0 6px rgba(255,209,102,0.55)',
      opacity: '0',
      transform: 'scale(0.3)',
      'pointer-events': 'none',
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
    if (ripple) {
      css(ripple, {
        left: (state.hotspotX ?? 0.08) * 100 + '%',
        top: (state.hotspotY ?? 0.08) * 100 + '%',
      });
    }
  }

  function triggerRipple() {
    if (!ripple || !visible() || state?.reducedMotion || reduce.matches) return;
    clearTimeout(rippleTimer);
    css(ripple, { transition: 'none', opacity: '0.92', transform: 'scale(0.35)' });
    void ripple.offsetWidth;
    css(ripple, {
      transition: 'transform 340ms cubic-bezier(.22,1,.36,1), opacity 340ms ease-out',
      opacity: '0',
      transform: 'scale(1.85)',
    });
    rippleTimer = setTimeout(() => {
      if (ripple) css(ripple, { transition: 'none', opacity: '0' });
    }, 360);
  }

  function conceal() {
    if (!host) return;
    css(host, { transition: 'none' });
    position = null;
    if (host.matches(':popover-open')) {
      try {
        host.hidePopover();
      } catch {}
    }
    css(host, { display: 'none' });
  }

  function render(move = false) {
    if (!state || state.url !== location.href || !document.documentElement || captureHidden) {
      conceal();
      return;
    }
    let box = rect(anchor);
    let park = false;
    if (state.mode === 'companion' && anchor?.tagName === 'VIDEO' && performance.now() > actionUntil) {
      action = false;
      actionPoint = null;
    }
    const at = action && actionPoint;
    if (at && (at.x < 0 || at.y < 0 || at.x >= innerWidth || at.y >= innerHeight)) {
      conceal();
      return;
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
      return;
    }
    mount();
    if (!canvas) return;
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
    const next = { x, y, park };
    if (!position || position.x !== x || position.y !== y) {
      const before =
        position &&
        visible() &&
        (move || position.park !== park) &&
        !state.reducedMotion &&
        !reduce.matches
          ? getComputedStyle(host).transform
          : null;
      const to = `translate3d(${x}px,${y}px,0)`;
      let duration = 0;
      if (before && before !== 'none') {
        const matrix = new DOMMatrixReadOnly(before);
        const distance = Math.hypot(x - matrix.m41, y - matrix.m42);
        if (distance >= 4) {
          duration = park
            ? Math.min(200, Math.max(100, 90 + distance * 0.2))
            : Math.min(190, Math.max(85, 70 + distance * 0.18));
        }
      }
      css(host, {
        left: '0px',
        top: '0px',
        transition: duration ? `transform ${duration}ms cubic-bezier(.22,1,.36,1)` : 'none',
        transform: to,
        display: 'block',
      });
    }
    position = next;
    if (host.hasAttribute('popover') && !host.matches(':popover-open')) {
      try {
        host.showPopover();
      } catch {}
    }
  }

  function queue() {
    if (!raf && visible()) {
      raf = requestAnimationFrame(() => {
        raf = 0;
        render();
      });
    }
  }

  function fullscreen() {
    unmount();
    render();
  }

  function onVisibility() {
    if (!state) return;
    if (visibleSince !== null && state.mode === 'clean') {
      remaining -= performance.now() - visibleSince;
    }
    visibleSince = null;
    stopTimers();
    if (!visible()) {
      if (host) css(host, { transition: 'none' });
      position = null;
      render();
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
    if (state.mode === 'companion') tick = setInterval(render, 400);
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
    if (state.reducedMotion && host) css(host, { transition: 'none' });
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
    if (!state || state.key !== key || state.url !== location.href) return;
    arrivalSerial++;
    const box = rect(el);
    actionPoint = box ? { x: box.left + box.w / 2, y: box.top + box.h / 2 } : null;
    watchAnchor(el);
    action = !!actionPoint;
    actionUntil = performance.now() + 950;
    remaining = state.hold;
    visibleSince = null;
    onVisibility();
    if (withRipple) triggerRipple();
  }

  async function arrive(el, key, withRipple = false) {
    point(el, key, false);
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
    const desired = { ...position };
    const reached = await new Promise((resolve) => {
      let frame = 0;
      let timer = 0;
      let done = false;
      const valid = () =>
        serial === arrivalSerial &&
        visible() &&
        state?.key === key &&
        state.url === location.href &&
        host?.isConnected &&
        el.isConnected &&
        anchor === el &&
        position?.x === desired.x &&
        position?.y === desired.y;
      const atTarget = () => {
        if (!valid()) return false;
        const r = host.getBoundingClientRect();
        return Math.hypot(r.left - desired.x, r.top - desired.y) <= 0.75;
      };
      const finish = (value) => {
        if (done) return;
        done = true;
        cancelAnimationFrame(frame);
        clearTimeout(timer);
        if (!value && serial === arrivalSerial && visible() && host?.isConnected && anchor === el) {
          action = false;
          actionPoint = null;
          watchAnchor(null);
          conceal();
        }
        document.removeEventListener('visibilitychange', visibilityChanged);
        resolve(value);
      };
      const visibilityChanged = () => {
        if (!visible()) finish(false);
      };
      const check = () => {
        if (!valid()) {
          finish(false);
          return;
        }
        if (atTarget()) {
          frame = requestAnimationFrame(() => finish(atTarget()));
        } else {
          frame = requestAnimationFrame(check);
        }
      };
      document.addEventListener('visibilitychange', visibilityChanged);
      timer = setTimeout(() => {
        if (!valid()) {
          finish(false);
          return;
        }
        cancelAnimationFrame(frame);
        css(host, { transition: 'none' });
        if (!atTarget()) {
          finish(false);
          return;
        }
        frame = requestAnimationFrame(() => finish(atTarget()));
        timer = setTimeout(() => finish(atTarget()), 45);
      }, 300);
      frame = requestAnimationFrame(check);
    });
    if (reached && withRipple) triggerRipple();
    return reached;
  }

  function setCaptureHidden(hidden) {
    captureHidden = hidden === true;
    onVisibility();
  }

  reduce.addEventListener('change', () => {
    if (host) css(host, { transition: 'none' });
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
    info: () => ({ cached: [...bitmaps.keys()] }),
  };
  globalThis[NAME] = api;
  return api.info();
})();
