// Runs in Chrome's isolated world, in the selected top-level document only.
export async function operate(input) {
  let attempted = false;
  try {
    if (
      location.origin !== input.origin ||
      location.href !== input.url ||
      Date.now() >= input.deadline
    ) {
      throw new Error('页面已变化或请求已过期，请重新观察');
    }

    const secret =
      'input[type=password],[autocomplete*="password" i],[autocomplete*="cc-" i],[autocomplete*="one-time-code" i]';
    const stateKey = '__agyStarlightTabState';
    const words = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
    const safeLink = (n) => {
      try {
        const u = new URL(n.href);
        return /^https?:$/.test(u.protocol) && !u.username && !u.password
          ? u.href.slice(0, 1500)
          : '';
      } catch {
        return '';
      }
    };

    function labelText(labelEl) {
      const walker = document.createTreeWalker(labelEl, NodeFilter.SHOW_TEXT);
      const parts = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (
          !node.parentElement?.closest(
            'select,textarea,button,input,[contenteditable=true],script,style'
          )
        ) {
          parts.push(node.nodeValue);
        }
      }
      return words(parts.join(' '));
    }

    function label(n) {
      const ids = words(n.getAttribute('aria-labelledby')).split(' ').filter(Boolean);
      const referenced = words(
        ids
          .map((id) => document.getElementById(id))
          .filter(Boolean)
          .map(labelText)
          .join(' ')
      );
      const associated = words(Array.from(n.labels ?? [], labelText).join(' '));
      return words(
        referenced ||
          n.getAttribute('aria-label') ||
          associated ||
          n.getAttribute('title') ||
          n.getAttribute('placeholder') ||
          (n.matches('input[type=button],input[type=submit],input[type=reset]') ? n.value : '') ||
          n.innerText ||
          n.querySelector('img')?.alt ||
          n.tagName
      ).slice(0, 160);
    }

    function roleOf(n) {
      const explicit = n.getAttribute('role');
      if (
        explicit &&
        [
          'button',
          'link',
          'tab',
          'checkbox',
          'radio',
          'switch',
          'menuitem',
          'option',
          'combobox',
          'listbox',
          'textbox',
          'searchbox',
          'slider',
        ].includes(explicit)
      ) {
        return explicit;
      }
      if (n.matches('select')) return n.multiple || n.size > 1 ? 'listbox' : 'combobox';
      if (n.matches('input[type=checkbox],input[type=radio]')) return n.type;
      if (n.matches('input[type=range]')) return 'slider';
      if (n.matches('input[type=search]')) return 'searchbox';
      if (n.matches('a[href]')) return 'link';
      if (n.matches('video')) return 'video';
      if (n.matches('button,summary,input[type=button],input[type=submit],input[type=reset]')) {
        return 'button';
      }
      return 'textbox';
    }

    function playerId(video) {
      const players = (globalThis.__agyStarlightPlayers ??= new WeakMap());
      const previous = players.get(video);
      if (previous?.src === video.currentSrc) return previous.id;
      const id = crypto.randomUUID();
      players.set(video, { id, src: video.currentSrc });
      return id;
    }

    if (input.op === 'verifyPlayback') {
      const players = [...document.querySelectorAll('video')];
      const v = input.expectedPlayerId
        ? players.find((el) => playerId(el) === input.expectedPlayerId)
        : players.find((el) => !el.paused) ?? players[0];
      if (!v) throw new Error('No video in this page');
      const from = v.currentTime;
      const src = v.currentSrc;
      const initial = document.visibilityState;
      let switched = false;
      let sought = v.seeking;
      let stayedMuted = v.muted;
      const changeView = () => {
        switched = true;
      };
      const seek = () => {
        sought = true;
      };
      const checkSound = () => {
        if (!v.muted) stayedMuted = false;
      };
      document.addEventListener('visibilitychange', changeView);
      v.addEventListener('seeking', seek);
      v.addEventListener('volumechange', checkSound);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      } finally {
        document.removeEventListener('visibilitychange', changeView);
        v.removeEventListener('seeking', seek);
        v.removeEventListener('volumechange', checkSound);
      }
      if (!v.isConnected || v.currentSrc !== src || location.href !== input.url) {
        throw new Error('Video changed during verification');
      }
      return {
        playerId: playerId(v),
        elementStayedMuted: stayedMuted && v.muted,
        visibility: switched || initial !== document.visibilityState ? 'mixed' : initial,
        verified: !sought && !v.seeking && !v.paused && !v.ended && v.currentTime - from >= 0.8,
        from: +from.toFixed(2),
        to: +v.currentTime.toFixed(2),
        paused: v.paused,
        muted: v.muted,
        title: document.title.slice(0, 200),
        url: location.href,
      };
    }

    if (input.op === 'observe') {
      const nodes = new Map();
      const tree = [];
      const videos = [];
      const headings = [];
      let truncated = false;
      let optionBudget = 160;
      const selector =
        'input:not([type=hidden]),textarea,select,button,summary,a[href],[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=menuitem],[role=combobox],[role=option],[role=slider],video,[contenteditable=true]';

      for (const h of [...document.querySelectorAll('h1,h2,h3')].slice(0, 20)) {
        const text = words(h.innerText).slice(0, 120);
        if (text) headings.push({ level: h.tagName.toLowerCase(), text });
      }

      for (const n of document.querySelectorAll(selector)) {
        const r = n.getBoundingClientRect();
        if (
          n.matches(secret) ||
          n.closest('[inert],[hidden]') ||
          r.width < 1 ||
          r.height < 1 ||
          getComputedStyle(n).visibility === 'hidden'
        ) {
          continue;
        }
        if (tree.length >= 180) {
          truncated = true;
          break;
        }
        const ref = String(tree.length + 1);
        const title = label(n);
        const href = n.tagName === 'A' ? safeLink(n) : '';
        const role = roleOf(n);
        const row = {
          ref,
          role,
          title,
          rect: {
            x: Math.round(r.left),
            y: Math.round(r.top),
            w: Math.round(r.width),
            h: Math.round(r.height),
          },
        };
        if (href) {
          const parsedHref = new URL(href);
          row.href = parsedHref.origin + parsedHref.pathname.slice(0, 180);
        }
        if (n.matches(':disabled,[aria-disabled=true]')) row.disabled = true;
        if (role === 'checkbox' || role === 'radio' || role === 'switch') {
          row.checked =
            'checked' in n ? n.checked : n.getAttribute('aria-checked') === 'true';
          if (n.indeterminate) row.indeterminate = true;
        }
        if (n.hasAttribute('aria-expanded')) {
          row.expanded = n.getAttribute('aria-expanded') === 'true';
        }
        if (n.hasAttribute('aria-selected')) {
          row.selected = n.getAttribute('aria-selected') === 'true';
        }
        if (role === 'textbox' || role === 'searchbox') {
          row.type = n.type ?? (n.isContentEditable ? 'contenteditable' : 'text');
          if (n.readOnly) row.readOnly = true;
          if (n.matches('input[type=email],input[type=tel],input[type=file]')) {
            row.hasValue = !!n.value;
          } else {
            row.value = String(n.isContentEditable ? n.innerText : n.value ?? '').slice(0, 200);
          }
        }
        if (n instanceof HTMLSelectElement) {
          row.multiple = n.multiple;
          row.optionCount = n.options.length;
          const count = Math.min(n.options.length, 50, optionBudget);
          optionBudget -= count;
          row.options = Array.from({ length: count }, (_, i) => {
            const o = n.options[i];
            return {
              label: o.label.slice(0, 150),
              selected: o.selected,
              disabled: o.matches(':disabled'),
            };
          });
        }
        nodes.set(ref, { n, title, href, role, type: n.type });
        tree.push(row);
      }

      for (const v of [...document.querySelectorAll('video')].slice(0, 3)) {
        videos.push({
          playerId: playerId(v),
          paused: v.paused,
          ended: v.ended,
          currentTime: Number(v.currentTime.toFixed(2)),
          duration: Number.isFinite(v.duration) ? Math.round(v.duration) : null,
          readyState: v.readyState,
          muted: v.muted,
        });
      }

      const snapshotId = crypto.randomUUID();
      const observedAt = Date.now();
      globalThis[stateKey] = { nodes, url: location.href, snapshotId, observedAt };
      return {
        snapshotId,
        observedAt,
        url: location.href,
        title: document.title.slice(0, 250),
        viewport: {
          width: innerWidth,
          height: innerHeight,
          scrollX: Math.round(scrollX),
          scrollY: Math.round(scrollY),
          scale: devicePixelRatio || 1,
        },
        visibility: document.visibilityState,
        headings,
        tree,
        truncated,
        videos,
        text: (document.body?.innerText ?? '').slice(0, 4000),
      };
    }

    const s = globalThis[stateKey];
    if (input.op === 'scroll' && !input.ref) {
      if (!s || s.snapshotId !== input.snapshotId || s.url !== location.href || Date.now() - s.observedAt >= 15000) {
        throw new Error('控件观察已过期，请重新观察');
      }
      delete globalThis[stateKey];
      const amt = Math.max(1, Math.min(3000, Number(input.amount) || 500));
      const dx = input.direction === 'left' ? -amt : input.direction === 'right' ? amt : 0;
      const dy = input.direction === 'up' ? -amt : input.direction === 'down' ? amt : 0;
      attempted = true;
      window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
      return { scrolled: true, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY) };
    }

    if (input.op !== 'checkVideoMute') delete globalThis[stateKey];
    if (
      !s ||
      s.snapshotId !== input.snapshotId ||
      s.url !== location.href ||
      Date.now() - s.observedAt >= 15000
    ) {
      throw new Error('控件观察已过期，请重新观察');
    }
    if (input.op === 'navigate') return { navigate: input.destination };

    const rec = s.nodes.get(input.ref);
    let el = rec?.n;
    if (input.op === 'follow' && rec?.href && (!el?.isConnected || safeLink(el) !== rec.href)) {
      const alternatives = [...document.querySelectorAll('a[href]')].filter(
        (n) => safeLink(n) === rec.href && label(n) === rec.title && n.getBoundingClientRect().width > 0
      );
      if (alternatives.length === 1) el = alternatives[0];
    }

    const validateTarget = () => {
      if (
        !el?.isConnected ||
        el.matches(secret) ||
        el.closest('[inert],[hidden]') ||
        el.matches(':disabled,[aria-disabled=true]') ||
        label(el) !== rec.title ||
        roleOf(el) !== rec.role ||
        el.type !== rec.type ||
        (rec.href && safeLink(el) !== rec.href)
      ) {
        throw new Error('目标控件已变化，请重新观察');
      }
      if (
        input.expectedPlayerId &&
        (!(el instanceof HTMLVideoElement) || playerId(el) !== input.expectedPlayerId)
      ) {
        throw new Error('播放器或片源已变化，请重新观察');
      }
      const protectedDialog = [...document.querySelectorAll(secret)].some((n) => {
        const r = n.getBoundingClientRect();
        if (!r.width || !r.height || r.bottom <= 0 || r.top >= innerHeight) return false;
        const at = document.elementFromPoint(
          Math.min(innerWidth - 1, Math.max(0, r.x + r.width / 2)),
          Math.min(innerHeight - 1, Math.max(0, r.y + r.height / 2))
        );
        return at === n || n.contains(at);
      });
      if (protectedDialog) throw new Error('页面显示了登录或安全输入框，请手动处理');
    };

    validateTarget();
    if (input.op === 'checkVideoMute') {
      if (!(el instanceof HTMLVideoElement)) throw new Error('请选择 video 控件');
      return { elementMuted: el.muted };
    }

    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const validateHit = () => {
      if (
        ['click', 'doubleClick', 'hover', 'fill', 'type', 'follow', 'submit', 'selectOption', 'setChecked'].includes(
          input.op
        )
      ) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) throw new Error('目标已隐藏，请重新观察');
        const cx = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
        const cy = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2;
        const at = document.elementFromPoint(cx, cy);
        if (!at || !(el === at || el.contains(at))) throw new Error('目标被遮挡，请重新观察');
      }
    };
    validateHit();

    globalThis.__agyStarlightShareKey = input.shareKey;
    globalThis.__agyStarlightFlight = input.callId;
    const active = () =>
      globalThis.__agyStarlightFlight === input.callId &&
      globalThis.__agyStarlightShareKey === input.shareKey;

    const withRipple = ['click', 'doubleClick', 'setChecked', 'follow'].includes(input.op);
    if (input.showCursor) {
      const cursor = globalThis.__agyStarlightCursor;
      const before = el.getBoundingClientRect();
      if (
        input.tabActive &&
        !document.hidden &&
        !input.reducedMotion &&
        typeof cursor?.arrive === 'function'
      ) {
        await cursor.arrive(el, input.shareKey, withRipple);
        if (
          !active() ||
          location.href !== input.url ||
          Date.now() >= input.deadline ||
          Date.now() - s.observedAt >= 15000
        ) {
          throw new Error('目标已变化，请重新观察');
        }
        validateTarget();
        validateHit();
        const after = el.getBoundingClientRect();
        if (['x', 'y', 'width', 'height'].some((k) => Math.abs(after[k] - before[k]) >= 1)) {
          throw new Error('目标位置已变化，请重新观察');
        }
      } else {
        cursor?.point(el, input.shareKey, withRipple);
      }
    }

    if (!active() || !el.isConnected || location.href !== input.url || Date.now() >= input.deadline) {
      throw new Error('目标已变化，请重新观察');
    }
    if (input.op === 'follow') {
      if (!rec.href) throw new Error('请选择链接');
      return { navigate: rec.href };
    }

    const fireChanges = () => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    switch (input.op) {
      case 'click':
        attempted = true;
        el.click();
        break;
      case 'doubleClick':
        attempted = true;
        el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
        break;
      case 'hover': {
        attempted = true;
        const r = el.getBoundingClientRect();
        const opts = {
          bubbles: true,
          cancelable: true,
          clientX: r.left + r.width / 2,
          clientY: r.top + r.height / 2,
          view: window,
        };
        el.dispatchEvent(new PointerEvent('pointerover', opts));
        el.dispatchEvent(new PointerEvent('pointerenter', { ...opts, bubbles: false }));
        el.dispatchEvent(new MouseEvent('mouseover', opts));
        el.dispatchEvent(new MouseEvent('mouseenter', { ...opts, bubbles: false }));
        return { hovered: true };
      }
      case 'setChecked': {
        if (
          !el.matches('input[type=checkbox],input[type=radio],[role=checkbox],[role=switch]') ||
          typeof input.checked !== 'boolean'
        ) {
          throw new Error('请选择复选框、单选按钮或开关，并指定勾选状态');
        }
        if (el.matches('input[type=checkbox],input[type=radio]')) {
          if (el.checked !== input.checked || el.indeterminate) {
            if (el.type === 'radio' && !input.checked) {
              throw new Error('请选中同组的另一个单选按钮');
            }
            attempted = true;
            if (el.indeterminate && el.checked === input.checked) {
              el.indeterminate = false;
              fireChanges();
            } else {
              el.click();
            }
          }
          return {
            fieldVerified: el.isConnected && !el.indeterminate && el.checked === input.checked,
            changed: attempted,
          };
        } else {
          const current = el.getAttribute('aria-checked') === 'true';
          if (current !== input.checked) {
            attempted = true;
            el.click();
          }
          return {
            fieldVerified: el.isConnected && (el.getAttribute('aria-checked') === 'true') === input.checked,
            changed: attempted,
          };
        }
      }
      case 'selectOption': {
        if (
          !(el instanceof HTMLSelectElement) ||
          !Array.isArray(input.labels) ||
          (!el.multiple && input.labels.length !== 1)
        ) {
          throw new Error('请按页面显示的名称选择选项');
        }
        const options = Array.from(el.options);
        const desired = new Set();
        for (const name of input.labels) {
          const matches = options.filter((o) => o.label === name || o.value === name);
          if (matches.length !== 1 || matches[0].matches(':disabled')) {
            throw new Error('选项不可用或名称不唯一，请重新观察');
          }
          desired.add(matches[0]);
        }
        const matches = () =>
          Array.from(el.options).filter((o) => o.selected).length === desired.size &&
          [...desired].every((o) => o.selected && o.closest('select') === el);
        if (!matches()) {
          if (options.some((o) => o.selected && o.matches(':disabled') && !desired.has(o))) {
            throw new Error('所选项目包含禁用选项');
          }
          attempted = true;
          if (el.multiple) {
            for (const o of options) o.selected = desired.has(o);
          } else {
            el.selectedIndex = options.indexOf([...desired][0]);
          }
          fireChanges();
        }
        return { fieldVerified: el.isConnected && matches(), changed: attempted };
      }
      case 'fill':
      case 'type': {
        if (typeof input.text !== 'string') throw new Error('请提供要输入的文本');
        if (el.isContentEditable) {
          attempted = true;
          el.focus();
          const next = input.op === 'type' ? (el.innerText || '') + input.text : input.text;
          el.innerText = next;
          fireChanges();
          return { fieldVerified: el.isConnected && el.innerText === next, changed: true };
        }
        const types = [
          'text',
          'search',
          'url',
          'tel',
          'email',
          'number',
          'date',
          'time',
          'month',
          'week',
          'datetime-local',
        ];
        if (
          !(el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && types.includes(el.type))) ||
          el.readOnly
        ) {
          throw new Error('请选择可填写的输入框');
        }
        const nextValue = input.op === 'type' ? (el.value || '') + input.text : input.text;
        const probe = el.cloneNode(false);
        probe.value = nextValue;
        if (probe.value !== nextValue) throw new Error('内容格式与输入框不符');
        const proto =
          el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        attempted = true;
        el.focus();
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, nextValue);
        fireChanges();
        return { fieldVerified: el.isConnected && el.value === nextValue, changed: true };
      }
      case 'press': {
        if (typeof input.key !== 'string' || !input.key) throw new Error('请指定按键名称');
        attempted = true;
        el.focus();
        const keyInit = { key: input.key, bubbles: true, cancelable: true };
        el.dispatchEvent(new KeyboardEvent('keydown', keyInit));
        el.dispatchEvent(new KeyboardEvent('keypress', keyInit));
        el.dispatchEvent(new KeyboardEvent('keyup', keyInit));
        if (input.key === 'Enter' && el.form && el.tagName === 'INPUT') {
          el.form.requestSubmit();
        }
        return { pressed: input.key };
      }
      case 'scroll': {
        const amt = Math.max(1, Math.min(3000, Number(input.amount) || 500));
        const dx = input.direction === 'left' ? -amt : input.direction === 'right' ? amt : 0;
        const dy = input.direction === 'up' ? -amt : input.direction === 'down' ? amt : 0;
        attempted = true;
        el.scrollBy({ left: dx, top: dy, behavior: 'instant' });
        return { scrolled: true };
      }
      case 'submit':
        if (!el.form) throw new Error('此输入框无表单，请点击页面提交按钮');
        attempted = true;
        el.form.requestSubmit();
        break;
      case 'play':
      case 'pauseVideo': {
        if (!(el instanceof HTMLVideoElement)) throw new Error('请选择 video 控件');
        if (input.op === 'pauseVideo') {
          attempted = true;
          el.pause();
          break;
        }
        attempted = true;
        let timer;
        try {
          if (input.muted === true) el.muted = true;
          await Promise.race([
            el.play(),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('播放器未响应')), 2500);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        return { played: !el.paused, currentTime: +el.currentTime.toFixed(2), muted: el.muted };
      }
      default:
        throw new Error('不支持的操作');
    }
    return { dispatched: true };
  } catch (err) {
    return { failure: err?.message || '页面操作失败', notDispatched: !attempted };
  }
}
