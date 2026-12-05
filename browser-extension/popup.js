const stateEl = document.getElementById('state');
const stateText = document.getElementById('stateText');
const contextEl = document.getElementById('context');
const titleEl = document.getElementById('title');
const siteEl = document.getElementById('site');
const shareBtn = document.getElementById('share');
const viewBtn = document.getElementById('view');
const stopBtn = document.getElementById('stop');
const noticeEl = document.getElementById('notice');

let currentPrefs = { mode: 'companion', reducedMotion: false };

function showError(message) {
  if (!message) {
    noticeEl.hidden = true;
    noticeEl.textContent = '';
    return;
  }
  noticeEl.hidden = false;
  noticeEl.textContent = message;
}

function originOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function renderPrefs(prefs) {
  currentPrefs = { ...currentPrefs, ...prefs };
  for (const btn of document.querySelectorAll('[data-mode]')) {
    btn.classList.toggle('active', btn.dataset.mode === currentPrefs.mode);
  }
  const motion = currentPrefs.reducedMotion ? 'instant' : 'fluent';
  for (const btn of document.querySelectorAll('[data-motion]')) {
    btn.classList.toggle('active', btn.dataset.motion === motion);
  }
}

function render(data) {
  if (data?.error) {
    showError(data.error);
    return;
  }
  showError('');
  renderPrefs(data.prefs || {});

  stateEl.className = 'pill';
  if (data.connected && data.shared) {
    stateEl.classList.add('online');
    stateText.textContent = data.activity?.label || '已共享';
  } else if (data.launcherReady) {
    stateEl.classList.add('ready');
    stateText.textContent = '可自动调用';
  } else {
    stateEl.classList.add('offline');
    stateText.textContent = '等待 Antigravity';
  }

  if (data.shared) {
    contextEl.textContent = data.shared.isCurrent ? '当前页已共享' : '后台任务页运行中';
    titleEl.textContent = data.shared.title || '未命名网页';
    siteEl.textContent = originOf(data.shared.url);
    shareBtn.hidden = data.shared.isCurrent;
    shareBtn.disabled = !data.currentTab?.shareable;
    shareBtn.textContent = '切换共享到当前页';
    viewBtn.hidden = data.shared.isCurrent;
    stopBtn.hidden = false;
  } else if (data.currentTab) {
    contextEl.textContent = '当前标签页';
    titleEl.textContent = data.currentTab.title || '未命名网页';
    siteEl.textContent = data.currentTab.shareable
      ? originOf(data.currentTab.url)
      : '此页面为浏览器内置页，不支持共享';
    shareBtn.hidden = false;
    shareBtn.disabled = !data.currentTab.shareable;
    shareBtn.textContent = '共享当前页';
    viewBtn.hidden = true;
    stopBtn.hidden = true;
  }
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: 'popup:state' });
  render(res);
}

shareBtn.addEventListener('click', async () => {
  shareBtn.disabled = true;
  const res = await chrome.runtime.sendMessage({ type: 'popup:shareCurrent' });
  if (res?.error) showError(res.error);
  await refresh();
});

viewBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup:focusTask' });
  window.close();
});

stopBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'popup:stop' });
  await refresh();
});

for (const btn of document.querySelectorAll('[data-mode]')) {
  btn.addEventListener('click', async () => {
    const next = { ...currentPrefs, mode: btn.dataset.mode };
    renderPrefs(next);
    const res = await chrome.runtime.sendMessage({ type: 'popup:setPrefs', prefs: next });
    if (res?.error) showError(res.error);
  });
}

for (const btn of document.querySelectorAll('[data-motion]')) {
  btn.addEventListener('click', async () => {
    const next = { ...currentPrefs, reducedMotion: btn.dataset.motion === 'instant' };
    renderPrefs(next);
    const res = await chrome.runtime.sendMessage({ type: 'popup:setPrefs', prefs: next });
    if (res?.error) showError(res.error);
  });
}

void refresh();
