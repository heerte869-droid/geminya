// Runs in Chrome's isolated world, in the selected top-level document only.
export async function operate(input) {
  let attempted = false;
  try {
    const samePageUrl = (a, b) => {
      if (a === b) return true;
      try {
        const ua = new URL(a);
        const ub = new URL(b);
        return ua.origin === ub.origin && ua.pathname === ub.pathname && ua.search === ub.search;
      } catch {
        return false;
      }
    };

    const isSubframe = window !== window.top;
    const isBlockedSubframe = (rawHref) => {
      try {
        const s = String(rawHref || '').toLowerCase();
        if (!s || s === 'about:blank' || s === 'about:srcdoc') return false;
        const u = new URL(s);
        if (!['http:', 'https:'].includes(u.protocol)) return true;
        const h = u.hostname;
        const p = u.pathname;
        if (
          /(^|\.)(stripe\.com|stripe\.network|paypal\.com|paypalobjects\.com|braintreegateway\.com|adyen\.com|squarecdn\.com|alipay\.com|pay\.weixin\.qq\.com)$/.test(h) ||
          /(^|\.)(recaptcha\.net|hcaptcha\.com|arkoselabs\.com|funcaptcha\.com|geetest\.com)$/.test(h) ||
          h === 'challenges.cloudflare.com' ||
          (h.endsWith('google.com') && p.startsWith('/recaptcha')) ||
          /(^|\.)(accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com)$/.test(h)
        ) {
          return true;
        }
        return false;
      } catch {
        return true;
      }
    };

    if (isSubframe) {
      if (!input.allowSubframe && !input.isSubframe) {
        return { skippedSubframe: true };
      }
      if (isBlockedSubframe(location.href)) {
        return { skippedSubframe: true, blockedSubframe: true };
      }
      if (Date.now() >= input.deadline) {
        throw new Error('页面已变化或请求已过期，请重新观察');
      }
      if (input.isSubframe && input.frameOrigin && location.origin !== input.frameOrigin) {
        throw new Error('子框架来源已变化，请重新观察');
      }
    } else if (
      location.origin !== input.origin ||
      !samePageUrl(location.href, input.url) ||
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

    // Walk light DOM + open Shadow DOM trees (Lit, Polymer, Material Web, Colab, YouTube, Reddit, etc.)
    function queryAllDeep(root, selector, maxDepth = 8, maxNodes = 8000) {
      const results = [];
      const seen = new Set();
      let scanned = 0;
      const walk = (node, depth) => {
        if (!node || depth > maxDepth || scanned >= maxNodes) return;
        let matches = [];
        try {
          matches = node.querySelectorAll(selector);
        } catch {
          return;
        }
        for (const el of matches) {
          if (!seen.has(el)) {
            seen.add(el);
            results.push(el);
          }
        }
        let all = [];
        try {
          all = node.querySelectorAll('*');
        } catch {
          return;
        }
        for (const el of all) {
          if (++scanned >= maxNodes) break;
          if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
        }
      };
      walk(root, 0);
      return results;
    }

    function deepElementFromPoint(x, y) {
      let cur = document.elementFromPoint(x, y);
      let depth = 0;
      while (cur && cur.shadowRoot && depth < 8) {
        const inner = cur.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === cur) break;
        cur = inner;
        depth++;
      }
      return cur;
    }

    function shadowContains(ancestor, descendant) {
      if (!ancestor || !descendant) return false;
      if (ancestor === descendant) return true;
      try {
        if (ancestor.contains(descendant)) return true;
      } catch {}
      let node = descendant;
      let steps = 0;
      while (node && steps < 24) {
        if (node === ancestor) return true;
        if (node.parentNode) {
          node = node.parentNode;
        } else if (node instanceof ShadowRoot && node.host) {
          node = node.host;
        } else {
          break;
        }
        steps++;
      }
      return false;
    }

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
      const rootNode = n.getRootNode?.() || document;
      const byId = (id) =>
        (typeof rootNode.getElementById === 'function' ? rootNode.getElementById(id) : null) ||
        document.getElementById(id);
      const ids = words(n.getAttribute('aria-labelledby')).split(' ').filter(Boolean);
      const referenced = words(
        ids
          .map(byId)
          .filter(Boolean)
          .map(labelText)
          .join(' ')
      );
      const associated = words(Array.from(n.labels ?? [], labelText).join(' '));
      let slotted = '';
      try {
        const slots = n.querySelectorAll ? [...n.querySelectorAll('slot')] : [];
        if (slots.length) {
          slotted = words(
            slots
              .flatMap((s) => (typeof s.assignedNodes === 'function' ? s.assignedNodes({ flatten: true }) : []))
              .map((node) => node.textContent || '')
              .join(' ')
          );
        }
        if (!slotted && rootNode instanceof ShadowRoot && rootNode.host) {
          const host = rootNode.host;
          slotted = words(host.getAttribute?.('aria-label') || host.innerText || host.textContent || '');
        }
      } catch {}
      return words(
        referenced ||
          n.getAttribute('aria-label') ||
          associated ||
          n.getAttribute('title') ||
          n.getAttribute('placeholder') ||
          (n.matches?.('input[type=button],input[type=submit],input[type=reset]') ? n.value : '') ||
          n.innerText ||
          slotted ||
          n.textContent ||
          n.querySelector?.('img')?.alt ||
          n.tagName
      ).slice(0, 160);
    }

    function roleOf(n) {
      const explicit = n.getAttribute?.('role');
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
          'menuitemradio',
          'menuitemcheckbox',
          'option',
          'treeitem',
          'combobox',
          'listbox',
          'textbox',
          'searchbox',
          'slider',
        ].includes(explicit)
      ) {
        return explicit;
      }
      const tag = (n.tagName || '').toLowerCase();
      if (tag === 'select') return n.multiple || n.size > 1 ? 'listbox' : 'combobox';
      if (n.matches?.('input[type=checkbox],input[type=radio]')) return n.type;
      if (n.matches?.('input[type=range]')) return 'slider';
      if (n.matches?.('input[type=search]')) return 'searchbox';
      if (n.matches?.('a[href]')) return 'link';
      if (tag === 'video') return 'video';
      if (tag === 'li') return 'option';
      if (
        n.matches?.('button,summary,input[type=button],input[type=submit],input[type=reset]') ||
        /^(?:md-|mwc-|paper-|colab-|yt-).*(?:button|chip|tab)$/i.test(tag)
      ) {
        return 'button';
      }
      if (tag === 'input' || tag === 'textarea' || n.isContentEditable) {
        return 'textbox';
      }
      return 'button';
    }

    function playerId(video) {
      const players = (globalThis.__agyStarlightPlayers ??= new WeakMap());
      const previous = players.get(video);
      if (previous?.src === video.currentSrc) return previous.id;
      const id = crypto.randomUUID();
      players.set(video, { id, src: video.currentSrc });
      return id;
    }

    function isHiddenEl(n) {
      if (!n || !n.isConnected) return true;
      if (n.closest?.('[inert],[hidden]')) return true;
      const style = getComputedStyle(n);
      if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') {
        // Still allow opacity:0 custom checkboxes/radios overlaid by labels
        if (!n.matches?.('input[type=checkbox],input[type=radio]')) return true;
      }
      return false;
    }

    if (input.op === 'verifyPlayback') {
      const players = queryAllDeep(document, 'video');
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
      if (!v.isConnected || v.currentSrc !== src || !samePageUrl(location.href, input.url)) {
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
      if (isSubframe && (innerWidth < 16 || innerHeight < 16 || document.visibilityState === 'hidden')) {
        return { skippedSubframe: true };
      }
      const nodes = new Map();
      const tree = [];
      const videos = [];
      const headings = [];
      let truncated = false;
      let optionBudget = 160;
      const selector = [
        'input:not([type=hidden])',
        'textarea',
        'select',
        'button',
        'summary',
        'a[href]',
        '[role=button]',
        '[role=link]',
        '[role=tab]',
        '[role=checkbox]',
        '[role=radio]',
        '[role=switch]',
        '[role=menuitem]',
        '[role=menuitemradio]',
        '[role=menuitemcheckbox]',
        '[role=combobox]',
        '[role=option]',
        '[role=treeitem]',
        '[role=slider]',
        '[onclick]',
        '[tabindex]:not([tabindex="-1"])',
        'video',
        '[contenteditable=true]',
        'md-filled-button',
        'md-outlined-button',
        'md-text-button',
        'md-icon-button',
        'md-filled-tonal-button',
        'paper-button',
        'mwc-button',
        'colab-connect-button',
        'colab-toolbar-button',
      ].join(',');

      for (const h of queryAllDeep(document, 'h1,h2,h3').slice(0, 24)) {
        const text = words(h.innerText || h.textContent).slice(0, 120);
        if (text) headings.push({ level: h.tagName.toLowerCase(), text });
      }

      const rawCandidates = queryAllDeep(document, selector);
      const standardSet = new Set();
      const popupInView = [];
      const inView = [];
      const offView = [];
      const POPUP_CONTAINER =
        '[role=dialog],[aria-modal=true],dialog,.flairselector,[role=listbox],[role=menu],[role=radiogroup]';

      const pushCandidate = (n, r) => {
        const visibleInViewport =
          r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
        if (visibleInViewport) {
          if (n.closest?.(POPUP_CONTAINER)) popupInView.push({ n, r });
          else inView.push({ n, r });
        } else {
          offView.push({ n, r });
        }
      };

      for (const n of rawCandidates) {
        if (n.matches?.(secret) || isHiddenEl(n)) continue;
        const r = n.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        // Skip custom web component host if its own shadowRoot already contains a native control we captured
        if (n.shadowRoot && n.shadowRoot.querySelector('button,a[href],input,textarea,select')) {
          continue;
        }
        // Skip generic non-interactive container divs/sections that only have tabindex for focus management
        if (
          n.hasAttribute?.('tabindex') &&
          !n.matches?.(
            'input,textarea,select,button,summary,a[href],[role],[onclick],label[for],[contenteditable=true]'
          )
        ) {
          const style = getComputedStyle(n);
          const txt = words(n.innerText || n.textContent);
          if (style.cursor !== 'pointer' || !txt || txt.length > 100 || r.width > 640 || r.height > 120) {
            continue;
          }
        }
        standardSet.add(n);
        pushCandidate(n, r);
      }

      // Second pass: discover compact visible clickable elements that use CSS cursor:pointer
      // or event delegation without ARIA roles (e.g., Reddit flair <li> items, custom dropdown options,
      // OAuth buttons built from <div>/<span>).
      const pointerPool = queryAllDeep(
        document,
        'li,label,a:not([href]),div,span',
        8,
        8000
      );
      const pointerAccepted = [];
      const pointerAcceptedSet = new Set();
      for (const el of pointerPool) {
        if (standardSet.has(el) || pointerAcceptedSet.has(el)) continue;
        if (el.tagName === 'LABEL' && el.control && standardSet.has(el.control)) continue;
        if (el.matches?.(secret) || isHiddenEl(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 10 || r.height < 10 || r.width > 640 || r.height > 120) continue;
        if (r.bottom < -240 || r.top > innerHeight + 240) continue;
        const txt = words(el.innerText || el.textContent);
        if (!txt || txt.length > 100) continue;
        const inPopupList =
          el.tagName === 'LI' && !!el.closest?.(POPUP_CONTAINER);
        const style = getComputedStyle(el);
        if (!inPopupList && style.cursor !== 'pointer') continue;
        // Avoid duplicating elements already inside or wrapping a standard interactive control
        let overlapsStandard = false;
        for (const std of standardSet) {
          if (shadowContains(std, el) || shadowContains(el, std)) {
            overlapsStandard = true;
            break;
          }
        }
        if (overlapsStandard) continue;
        // Avoid duplicating inner child (e.g., <span> inside <li cursor:pointer>) with identical text
        let redundantChild = false;
        for (const prev of pointerAccepted) {
          if (shadowContains(prev.el, el) && prev.txt === txt) {
            redundantChild = true;
            break;
          }
        }
        if (redundantChild) continue;
        pointerAccepted.push({ el, r, txt });
        pointerAcceptedSet.add(el);
        pushCandidate(el, r);
      }

      const ordered = [...popupInView, ...inView, ...offView];
      const MAX_TREE = isSubframe ? 80 : 220;
      for (const { n, r } of ordered) {
        if (tree.length >= MAX_TREE) {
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
        if (n.matches?.(':disabled,[aria-disabled=true]')) row.disabled = true;
        if (role === 'checkbox' || role === 'radio' || role === 'switch') {
          row.checked =
            'checked' in n ? n.checked : n.getAttribute('aria-checked') === 'true';
          if (n.indeterminate) row.indeterminate = true;
        }
        if (n.hasAttribute?.('aria-expanded')) {
          row.expanded = n.getAttribute('aria-expanded') === 'true';
        }
        if (n.hasAttribute?.('aria-selected')) {
          row.selected = n.getAttribute('aria-selected') === 'true';
        }
        if (role === 'textbox' || role === 'searchbox') {
          row.type = n.type ?? (n.isContentEditable ? 'contenteditable' : 'text');
          if (n.readOnly) row.readOnly = true;
          if (n.matches?.('input[type=email],input[type=tel],input[type=file]')) {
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

      for (const v of queryAllDeep(document, 'video').slice(0, 3)) {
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

      const collectDeepText = (root, maxLen = 6000) => {
        const direct = (document.body?.innerText ?? '').trim();
        // Also collect text inside open Shadow DOM trees (e.g. Bilibili <bili-comments>,
        // Reddit <shreddit-comment>, Colab cells) even when light-DOM body text exceeds 200 chars.
        const shadowChunks = [];
        let shadowLen = 0;
        const shadowBudget = direct.length >= 200 ? 3400 : maxLen;
        const walkShadowText = (node, depth = 0) => {
          if (!node || depth > 10 || shadowLen >= shadowBudget) return;
          if (node.nodeType === 3) {
            const t = words(node.nodeValue);
            if (t) {
              shadowChunks.push(t);
              shadowLen += t.length + 1;
            }
            return;
          }
          if (node.nodeType !== 1 && node.nodeType !== 11) return;
          const tag = (node.tagName || '').toLowerCase();
          if (['script', 'style', 'noscript', 'svg', 'template'].includes(tag)) return;
          if (node.nodeType === 1 && (node.hidden || node.getAttribute?.('aria-hidden') === 'true')) return;
          if (node.shadowRoot) walkShadowText(node.shadowRoot, depth + 1);
          for (const child of node.childNodes || []) {
            if (shadowLen >= shadowBudget) break;
            walkShadowText(child, depth + 1);
          }
        };

        // Discover top-level open shadow hosts and prioritize those near/in the visible viewport
        const shadowHosts = [];
        const allEls = root?.querySelectorAll ? root.querySelectorAll('*') : [];
        let scanned = 0;
        for (const el of allEls) {
          if (++scanned > 6000) break;
          if (!el.shadowRoot) continue;
          const r = el.getBoundingClientRect?.();
          const inView = r && r.bottom > -200 && r.top < innerHeight + 600 && r.width > 0 && r.height > 0;
          shadowHosts.push({ el, inView: Boolean(inView) });
        }
        shadowHosts.sort((a, b) => Number(b.inView) - Number(a.inView));
        for (const { el } of shadowHosts) {
          if (shadowLen >= shadowBudget) break;
          walkShadowText(el.shadowRoot, 1);
        }

        const shadowText = shadowChunks.join('\n').slice(0, shadowBudget);
        if (direct.length >= 200) {
          if (shadowText.length >= 20) {
            const lightBudget = Math.max(1200, maxLen - shadowText.length - 20);
            return `${direct.slice(0, lightBudget)}\n\n[Shadow DOM]\n${shadowText}`.slice(0, maxLen);
          }
          return direct.slice(0, 4000);
        }
        if (shadowText.length > direct.length) return shadowText;
        return direct.slice(0, maxLen);
      };

      const extractedText = collectDeepText(document.body, isSubframe ? 1600 : 6000);
      if (isSubframe && tree.length === 0 && extractedText.trim().length < 12) {
        return { skippedSubframe: true };
      }
      const snapshotId = crypto.randomUUID();
      const observedAt = Date.now();
      globalThis[stateKey] = { nodes, url: location.href, snapshotId, observedAt };
      return {
        ...(isSubframe ? { isSubframe: true, frameUrl: location.href, frameOrigin: location.origin } : {}),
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
        text: extractedText,
      };
    }

    const SNAPSHOT_TTL_MS = 120000;
    const s = globalThis[stateKey];
    const snapshotFresh = (snap) =>
      snap &&
      snap.snapshotId === input.snapshotId &&
      samePageUrl(snap.url, location.href) &&
      Date.now() - snap.observedAt < SNAPSHOT_TTL_MS;

    if (input.op === 'scroll' && !input.ref) {
      if (!snapshotFresh(s)) {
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

    if (input.op === 'press' && !input.ref) {
      if (!snapshotFresh(s)) {
        throw new Error('控件观察已过期，请重新观察');
      }
      delete globalThis[stateKey];
      let targetEl =
        document.activeElement && document.activeElement !== document.body
          ? document.activeElement
          : document.body;
      while (targetEl?.shadowRoot?.activeElement) {
        targetEl = targetEl.shadowRoot.activeElement;
      }
      if (targetEl?.matches?.(secret)) {
        throw new Error('安全输入框不可操作，请手动处理');
      }
      const keyName = String(input.key || '');
      if (!keyName) throw new Error('请指定按键名称');
      attempted = true;
      const keyInit = buildKeyInit(keyName);
      targetEl.dispatchEvent(new KeyboardEvent('keydown', keyInit));
      targetEl.dispatchEvent(new KeyboardEvent('keypress', keyInit));
      targetEl.dispatchEvent(new KeyboardEvent('keyup', keyInit));
      return { pressed: keyName };
    }

    if (input.op !== 'checkVideoMute') delete globalThis[stateKey];
    if (!snapshotFresh(s)) {
      throw new Error('控件观察已过期，请重新观察');
    }
    if (input.op === 'navigate') return { navigate: input.destination };

    const rec = s.nodes.get(input.ref);
    let el = rec?.n;
    if (input.op === 'follow' && rec?.href && (!el?.isConnected || safeLink(el) !== rec.href)) {
      const alternatives = queryAllDeep(document, 'a[href]').filter(
        (n) => safeLink(n) === rec.href && label(n) === rec.title && n.getBoundingClientRect().width > 0
      );
      if (alternatives.length === 1) el = alternatives[0];
    }

    const hasProtectedDialog = () =>
      queryAllDeep(document, secret).some((n) => {
        const r = n.getBoundingClientRect();
        if (!r.width || !r.height || r.bottom <= 0 || r.top >= innerHeight) return false;
        const at = deepElementFromPoint(
          Math.min(innerWidth - 1, Math.max(0, r.x + r.width / 2)),
          Math.min(innerHeight - 1, Math.max(0, r.y + r.height / 2))
        );
        return at === n || shadowContains(n, at);
      });

    const validateTarget = () => {
      if (
        !rec ||
        !el?.isConnected ||
        el.matches?.(secret) ||
        el.closest?.('[inert],[hidden]') ||
        el.matches?.(':disabled,[aria-disabled=true]') ||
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
      if (hasProtectedDialog()) throw new Error('页面显示了登录或安全输入框，请手动处理');
    };

    validateTarget();
    if (input.op === 'checkVideoMute') {
      if (!(el instanceof HTMLVideoElement)) throw new Error('请选择 video 控件');
      return { elementMuted: el.muted };
    }

    // Scroll into view safely (center if near sticky header/footer edges)
    const preRect = el.getBoundingClientRect();
    const nearEdge =
      preRect.top < 80 || preRect.bottom > innerHeight - 60 || preRect.left < 0 || preRect.right > innerWidth;
    el.scrollIntoView({
      block: nearEdge ? 'center' : 'nearest',
      inline: 'nearest',
      behavior: 'instant',
    });

    const hitMatches = (targetEl, hitEl) => {
      if (!hitEl) return false;
      if (targetEl === hitEl || shadowContains(targetEl, hitEl) || shadowContains(hitEl, targetEl)) {
        return true;
      }
      if (targetEl.labels && Array.from(targetEl.labels).some((l) => l === hitEl || shadowContains(l, hitEl))) {
        return true;
      }
      // Custom checkbox/radio overlaid by sibling label wrapper inside same label
      const closestLabel = targetEl.closest?.('label');
      if (closestLabel && shadowContains(closestLabel, hitEl)) return true;
      // CodeMirror 5 / ByteMD hidden <textarea> overlaid by .CodeMirror-lines inside .CodeMirror
      const closestCm = targetEl.tagName === 'TEXTAREA' ? targetEl.closest?.('.CodeMirror, .bytemd-editor') : null;
      if (closestCm && shadowContains(closestCm, hitEl)) return true;
      return false;
    };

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
        const at = deepElementFromPoint(cx, cy);
        if (!hitMatches(el, at)) throw new Error('目标被遮挡，请重新观察');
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
          !samePageUrl(location.href, input.url) ||
          Date.now() >= input.deadline ||
          Date.now() - s.observedAt >= SNAPSHOT_TTL_MS
        ) {
          throw new Error('目标已变化，请重新观察');
        }
        validateTarget();
        validateHit();
        const after = el.getBoundingClientRect();
        if (['x', 'y', 'width', 'height'].some((k) => Math.abs(after[k] - before[k]) >= 4)) {
          throw new Error('目标位置已变化，请重新观察');
        }
      } else {
        cursor?.point(el, input.shareKey, withRipple);
      }
    }

    if (
      !active() ||
      !el.isConnected ||
      (!isSubframe && !samePageUrl(location.href, input.url)) ||
      (isSubframe && input.frameOrigin && location.origin !== input.frameOrigin) ||
      Date.now() >= input.deadline
    ) {
      throw new Error('目标已变化，请重新观察');
    }
    if (input.op === 'follow') {
      if (!rec.href) throw new Error('请选择链接');
      return { navigate: rec.href };
    }

    const fireChanges = (insertedText) => {
      try {
        el.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            composed: true,
            inputType: 'insertText',
            data: typeof insertedText === 'string' ? insertedText : null,
          })
        );
      } catch {
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    };

    const pointerOpts = () => {
      const r = el.getBoundingClientRect();
      return {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: Math.round(r.left + r.width / 2),
        clientY: Math.round(r.top + r.height / 2),
        button: 0,
        buttons: 1,
        view: window,
      };
    };

    function buildKeyInit(rawKey) {
      const parts = String(rawKey || '')
        .split('+')
        .map((p) => p.trim())
        .filter(Boolean);
      let metaKey = false;
      let ctrlKey = false;
      let altKey = false;
      let shiftKey = false;
      let key = rawKey;
      if (parts.length > 1) {
        key = parts.pop();
        for (const mod of parts) {
          const m = mod.toLowerCase();
          if (m === 'meta' || m === 'cmd' || m === 'command' || m === 'super') metaKey = true;
          else if (m === 'ctrl' || m === 'control') ctrlKey = true;
          else if (m === 'alt' || m === 'option') altKey = true;
          else if (m === 'shift') shiftKey = true;
        }
      }
      const map = {
        Enter: { code: 'Enter', keyCode: 13 },
        Escape: { code: 'Escape', keyCode: 27 },
        Tab: { code: 'Tab', keyCode: 9 },
        Backspace: { code: 'Backspace', keyCode: 8 },
        ArrowDown: { code: 'ArrowDown', keyCode: 40 },
        ArrowUp: { code: 'ArrowUp', keyCode: 38 },
        ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
        ArrowRight: { code: 'ArrowRight', keyCode: 39 },
        ' ': { code: 'Space', keyCode: 32 },
        Space: { key: ' ', code: 'Space', keyCode: 32 },
      };
      const extra = map[key] || {};
      return {
        key: extra.key || key,
        code: extra.code || (key.length === 1 ? `Key${key.toUpperCase()}` : key),
        keyCode: extra.keyCode || 0,
        which: extra.keyCode || 0,
        metaKey,
        ctrlKey,
        altKey,
        shiftKey,
        bubbles: true,
        cancelable: true,
        composed: true,
      };
    }

    switch (input.op) {
      case 'click': {
        attempted = true;
        const opts = pointerOpts();
        el.dispatchEvent(new PointerEvent('pointerdown', { ...opts, pointerId: 1, isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mousedown', opts));
        el.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0, pointerId: 1, isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
        el.click();
        break;
      }
      case 'doubleClick': {
        attempted = true;
        const opts = pointerOpts();
        el.dispatchEvent(new MouseEvent('mousedown', { ...opts, detail: 1 }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0, detail: 1 }));
        el.dispatchEvent(new MouseEvent('click', { ...opts, buttons: 0, detail: 1 }));
        el.dispatchEvent(new MouseEvent('mousedown', { ...opts, detail: 2 }));
        el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0, detail: 2 }));
        el.dispatchEvent(new MouseEvent('dblclick', { ...opts, buttons: 0, detail: 2 }));
        break;
      }
      case 'hover': {
        attempted = true;
        const opts = { ...pointerOpts(), buttons: 0 };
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
          // Draft.js / Slate / Lexical / ProseMirror manage internal React/editor state in the page's
          // MAIN world; mutating innerText from Chrome's ISOLATED world desyncs them. Delegate clean
          // paste/insertText to the worker's MAIN-world bridge when on Draft.js.
          if (el.classList?.contains('public-DraftEditor-content') || el.closest?.('.DraftEditor-root')) {
            return { fieldVerified: true, changed: true, needsMainWorldSync: 'draftjs' };
          }
          const verifyEditableText = (expected) => {
            const actual = (el.innerText || el.textContent || '').replace(/\r\n/g, '\n').trim();
            const want = expected.replace(/\r\n/g, '\n').trim();
            if (!want) return actual === '';
            const head = want.slice(0, 20);
            const tail = want.slice(-20);
            return actual.includes(head) && actual.includes(tail);
          };
          const writeLineNodes = (targetNode, textStr, appendMode) => {
            const lines = textStr.replace(/\r\n/g, '\n').split('\n');
            if (!appendMode) {
              while (targetNode.firstChild) targetNode.removeChild(targetNode.firstChild);
            } else if (targetNode.childNodes.length && lines.length) {
              // Keep inline append clean unless textStr starts with newline
            }
            const frag = document.createDocumentFragment();
            lines.forEach((line, idx) => {
              if (idx > 0) frag.appendChild(document.createElement('br'));
              if (line.length) frag.appendChild(document.createTextNode(line));
            });
            targetNode.appendChild(frag);
          };
          const inShadow = typeof ShadowRoot !== 'undefined' && el.getRootNode?.() instanceof ShadowRoot;
          const hasNewlines = /\r|\n/.test(input.text);
          // Use Blink's native C++ editing command (`execCommand('insertText')`) FIRST when outside
          // Shadow DOM so Lexical/Slate/ProseMirror receive a native main-world editing transaction.
          // Inside Shadow DOM with multi-line text (e.g. Bilibili Web `<bili-comment-rich-textarea>`),
          // Chromium's window.getSelection() + execCommand can drop lines after '\n', so we build
          // explicit TextNode + <br> fragments and verify both head and tail.
          let synced = false;
          if (!inShadow || !hasNewlines) {
            try {
              const root = el.getRootNode?.();
              const sel = root && typeof root.getSelection === 'function' ? root.getSelection() : window.getSelection();
              const range = document.createRange();
              range.selectNodeContents(el);
              if (input.op === 'type') range.collapse(false);
              sel.removeAllRanges();
              sel.addRange(range);
              if (input.op === 'fill') {
                document.execCommand('selectAll', false, null);
                document.execCommand('delete', false, null);
              }
              const ok = document.execCommand('insertText', false, input.text);
              if (ok && verifyEditableText(input.text)) {
                synced = true;
              }
            } catch {}
          }
          if (!synced) {
            writeLineNodes(el, input.text, input.op === 'type');
            try {
              el.dispatchEvent(
                new InputEvent('beforeinput', {
                  bubbles: true,
                  cancelable: true,
                  composed: true,
                  inputType: 'insertFromPaste',
                  data: input.text,
                })
              );
            } catch {}
            fireChanges(input.text);
          }
          return {
            fieldVerified: el.isConnected && verifyEditableText(input.text),
            changed: true,
          };
        }
        // CodeMirror 5 / ByteMD hidden <textarea>: delegate to MAIN-world cm.setValue() so CM5
        // updates its live buffer, Markdown preview, and word count cleanly.
        if (el instanceof HTMLTextAreaElement && el.closest?.('.CodeMirror, .bytemd-editor')) {
          attempted = true;
          el.focus();
          return { fieldVerified: true, changed: true, needsMainWorldSync: 'codemirror5' };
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
        fireChanges(input.text);
        return { fieldVerified: el.isConnected && el.value === nextValue, changed: true };
      }
      case 'upload': {
        const stagedStore = globalThis.__agyStarlightUploadStaging;
        const stagedEntry =
          typeof input.uploadId === 'string' && input.uploadId ? stagedStore?.get(input.uploadId) : null;
        let builtFiles = [];
        let totalSize = 0;
        const fileNames = [];
        let streamed = false;
        try {
          if (typeof input.uploadId === 'string' && input.uploadId) {
            if (!stagedEntry || !Array.isArray(stagedEntry.files) || !stagedEntry.files.length) {
              throw new Error('大文件分片缓冲区不存在或已过期，请重新上传');
            }
            streamed = true;
            for (const f of stagedEntry.files) {
              if (!Array.isArray(f.chunks) || f.received !== f.chunkCount || f.chunks.some((c) => !c)) {
                throw new Error(`文件分片不完整 (${f.fileName}: ${f.received}/${f.chunkCount})`);
              }
              let fSize = 0;
              for (const c of f.chunks) fSize += c.byteLength;
              totalSize += fSize;
              fileNames.push(f.fileName);
              builtFiles.push(
                new File(f.chunks, f.fileName, {
                  type: f.fileMime || 'application/octet-stream',
                  lastModified: Date.now(),
                })
              );
            }
          } else {
            const fileList = Array.isArray(input.files) && input.files.length
              ? input.files
              : typeof input.fileBase64 === 'string' && input.fileBase64 && typeof input.fileName === 'string'
                ? [{ fileName: input.fileName, fileMime: input.fileMime, fileBase64: input.fileBase64 }]
                : [];
            if (!fileList.length) {
              throw new Error('请提供要上传的文件内容与文件名');
            }
            for (const item of fileList) {
              const bin = atob(item.fileBase64);
              const bytes = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
              totalSize += bytes.length;
              fileNames.push(item.fileName);
              builtFiles.push(
                new File([bytes], item.fileName, {
                  type: item.fileMime || 'application/octet-stream',
                  lastModified: Date.now(),
                })
              );
            }
          }

          const matchesAccept = (inp, filesArr) => {
            const raw = String(inp?.getAttribute?.('accept') || '').trim();
            if (!raw) return null; // neutral (no accept filter)
            const tokens = raw
              .split(',')
              .map((t) => t.trim().toLowerCase())
              .filter(Boolean);
            if (!tokens.length) return null;
            return filesArr.every((file) => {
              const nameLower = String(file.name || '').toLowerCase();
              const mimeLower = String(file.type || '').toLowerCase();
              const dotIdx = nameLower.lastIndexOf('.');
              const ext = dotIdx >= 0 ? nameLower.slice(dotIdx) : '';
              return tokens.some((tok) => {
                if (tok === '*/*') return true;
                if (tok.startsWith('.')) return ext === tok;
                if (tok.endsWith('/*')) return mimeLower.startsWith(tok.slice(0, -1));
                return mimeLower === tok;
              });
            });
          };

          const pickBestFileInput = (candidates, anchorEl) => {
            if (!candidates || !candidates.length) return null;
            if (candidates.length === 1) return candidates[0];
            // 1. Prefer unique explicit `accept` attribute match (crucial when a form has separate
            //    PPT/PDF and MP4/MOV upload fields inside the same container).
            const acceptMatched = candidates.filter((c) => matchesAccept(c, builtFiles) === true);
            if (acceptMatched.length === 1) return acceptMatched[0];
            const pool = acceptMatched.length > 0 ? acceptMatched : candidates;
            // 2. Disambiguate by geometric proximity to the targeted button/dropzone.
            const ar = anchorEl?.getBoundingClientRect?.();
            if (ar && (ar.width > 0 || ar.height > 0)) {
              const ax = ar.left + ar.width / 2;
              const ay = ar.top + ar.height / 2;
              let best = null;
              let bestDist = Infinity;
              for (const cand of pool) {
                let cr = cand.getBoundingClientRect();
                if (cr.width === 0 && cr.height === 0 && cand.parentElement) {
                  cr = cand.parentElement.getBoundingClientRect();
                }
                if (cr.width === 0 && cr.height === 0) continue;
                const d = Math.hypot(cr.left + cr.width / 2 - ax, cr.top + cr.height / 2 - ay);
                if (d < bestDist) {
                  bestDist = d;
                  best = cand;
                }
              }
              if (best) return best;
            }
            return null;
          };

          const findFileInput = (rootEl) => {
            if (!rootEl) return null;
            if (rootEl instanceof HTMLInputElement && rootEl.type === 'file') return rootEl;
            const directDeep = queryAllDeep(rootEl, 'input[type="file"]', 6, 1500);
            const directPick = pickBestFileInput(directDeep, rootEl);
            if (directPick) return directPick;
            const lbl = rootEl.closest?.('label');
            if (lbl) {
              if (lbl.control instanceof HTMLInputElement && lbl.control.type === 'file') return lbl.control;
              const inLbl = queryAllDeep(lbl, 'input[type="file"]', 4, 500);
              const lblPick = pickBestFileInput(inLbl, rootEl);
              if (lblPick) return lblPick;
            }
            const parentOrHost = (node) => {
              if (!node) return null;
              if (node.parentElement) return node.parentElement;
              const r = node.getRootNode?.();
              return r && r.host ? r.host : null;
            };
            let cur = parentOrHost(rootEl);
            for (let i = 0; i < 6 && cur; i += 1) {
              const found = queryAllDeep(cur, 'input[type="file"]', 6, 1500);
              const picked = pickBestFileInput(found, rootEl);
              if (picked) return picked;
              cur = parentOrHost(cur);
            }
            // Final fallback for portal-mounted hidden file inputs (unique overall or unique accept match)
            const allDocInputs = queryAllDeep(document, 'input[type="file"]', 8, 2000);
            if (allDocInputs.length === 1) return allDocInputs[0];
            const uniqueDocAccept = allDocInputs.filter((c) => matchesAccept(c, builtFiles) === true);
            if (uniqueDocAccept.length === 1) return uniqueDocAccept[0];
            return null;
          };

          const fileInput = findFileInput(el);
          if (!fileInput) {
            throw new Error('未在目标控件附近找到文件上传输入框 (<input type="file">)');
          }
          const dt = new DataTransfer();
          for (const fileObj of builtFiles) dt.items.add(fileObj);
          attempted = true;
          fileInput.files = dt.files;
          fileInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          fileInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          return {
            uploaded: true,
            streamed,
            fileName: fileNames[0],
            fileNames,
            size: totalSize,
            fileCount: fileInput.files?.length || 0,
          };
        } finally {
          if (typeof input.uploadId === 'string' && input.uploadId) {
            stagedStore?.delete(input.uploadId);
          }
        }
      }
      case 'press': {
        if (typeof input.key !== 'string' || !input.key) throw new Error('请指定按键名称');
        attempted = true;
        el.focus();
        const keyInit = buildKeyInit(input.key);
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
