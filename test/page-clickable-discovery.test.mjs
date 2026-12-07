import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { chromium } from 'playwright-core';

const PAGE_JS = path.resolve(import.meta.dirname, '../browser-extension/page.js');

test('page.js discovers non-ARIA cursor:pointer flair <li>, [onclick], and menuitemradio without duplicating link spans', async (t) => {
  const src = await fs.readFile(PAGE_JS, 'utf8');
  const executableSrc = src.replace(/^export\s+async\s+function\s+operate/m, 'async function operate');

  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    });
  } catch {
    t.skip('Google Chrome executable unavailable');
    return;
  }

  const html = `
      <!doctype html>
      <html>
        <head>
          <style>
            .flairselector { position: fixed; top: 200px; left: 100px; width: 220px; background: #fff; border: 1px solid #999; padding: 8px; }
            .flairselector ul { list-style: none; padding: 0; margin: 0; }
            .flairselector li { cursor: pointer; padding: 4px 8px; margin: 2px 0; }
            .linkflairlabel { display: inline-block; padding: 2px 6px; background: #ca8a04; color: #fff; }
            .oauth-btn { cursor: pointer; display: inline-block; padding: 6px 12px; border: 1px solid #ccc; }
          </style>
        </head>
        <body>
          <a href="https://example.com/docs" style="cursor:pointer"><span style="cursor:pointer">Docs Link</span></a>
          <div class="oauth-btn" onclick="window.__oauthClicked = true">Sign in with Google</div>
          <div role="menu">
            <div role="menuitemradio" aria-checked="false" onclick="window.__radioClicked = true">Dark Mode</div>
          </div>
          <div class="flairselector">
            <h2>select flair</h2>
            <ul>
              <li id="li-q"><span class="linkflairlabel">Question | Help</span></li>
              <li id="li-r"><span class="linkflairlabel">Resources</span></li>
              <li id="li-m"><span class="linkflairlabel">New Model</span></li>
            </ul>
            <button id="apply-btn" onclick="window.__applied = window.__selectedFlair">apply</button>
          </div>
          <script>
            document.querySelectorAll('.flairselector li').forEach((li) => {
              li.addEventListener('click', () => {
                window.__selectedFlair = li.innerText.trim();
              });
            });
          </script>
        </body>
      </html>
    `;
  const server = http.createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
    await page.goto(`http://127.0.0.1:${port}/submit`, { waitUntil: 'load' });

    const obs = await page.evaluate(async (fnSrc) => {
      const operate = new Function(`${fnSrc}; return operate;`)();
      return operate({
        op: 'observe',
        origin: location.origin,
        url: location.href,
        deadline: Date.now() + 10000,
      });
    }, executableSrc);

    const resourcesItems = obs.tree.filter((n) => n.title === 'Resources');
    assert.equal(resourcesItems.length, 1, 'Resources flair should appear exactly once (no duplicate inner span)');
    assert.equal(resourcesItems[0].role, 'option');

    const docsItems = obs.tree.filter((n) => n.title === 'Docs Link');
    assert.equal(docsItems.length, 1, 'Standard link span should not be duplicated');
    assert.equal(docsItems[0].role, 'link');

    const oauthItem = obs.tree.find((n) => n.title === 'Sign in with Google');
    assert.ok(oauthItem, 'onclick div button should be discovered');
    assert.equal(oauthItem.role, 'button');

    const radioItem = obs.tree.find((n) => n.title === 'Dark Mode');
    assert.ok(radioItem, 'menuitemradio should be discovered');
    assert.equal(radioItem.role, 'menuitemradio');

    // Verify popup items are prioritized ahead of background items
    const docsIdx = obs.tree.findIndex((n) => n.title === 'Docs Link');
    const resIdx = obs.tree.findIndex((n) => n.title === 'Resources');
    assert.ok(resIdx < docsIdx, 'Popup/flair items should be prioritized ahead of regular page controls');

    // Simulate 25 seconds elapsed (would fail under old 20s TTL, must succeed under 60s TTL)
    const clickRes = await page.evaluate(
      async ({ fnSrc, snapshotId, ref }) => {
        globalThis.__agyStarlightTabState.observedAt -= 25000;
        const operate = new Function(`${fnSrc}; return operate;`)();
        await operate({
          op: 'click',
          ref,
          snapshotId,
          origin: location.origin,
          url: location.href,
          deadline: Date.now() + 10000,
          showCursor: false,
          shareKey: 'test',
          callId: 'c1',
        });
        return { selected: window.__selectedFlair };
      },
      { fnSrc: executableSrc, snapshotId: obs.snapshotId, ref: resourcesItems[0].ref }
    );

    assert.equal(clickRes.selected, 'Resources', 'Clicking discovered flair <li> must fire its delegated click handler');
  } finally {
    await browser.close();
    server.close();
  }
});
