import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('MCP server exposes Studio MCP App, model tools, app-only isolation, and security checks end-to-end', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-mcp-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'bin', 'mcp-server.mjs'), `--data-dir=${dataDir}`],
  });
  const client = new Client({ name: 'starlight-test-client', version: '1.0.0' });

  try {
    await client.connect(transport);

    // 0. Verify MCP server instructions are exposed for proactive CUA guidance
    const instructions = client.getInstructions();
    assert.ok(typeof instructions === 'string' && instructions.includes('chrome_action(action="upload"'));

    // 1. Verify UI resource
    const { resources } = await client.listResources();
    const studioRes = resources.find((r) => r.uri === 'ui://starlight-cursor/studio.html');
    assert.ok(studioRes, 'Studio UI resource should be listed');
    assert.equal(studioRes.mimeType, 'text/html;profile=mcp-app');

    const read = await client.readResource({ uri: 'ui://starlight-cursor/studio.html' });
    assert.ok(read.contents[0].text.includes('Geminya'));

    // 2. Verify tools & metadata
    const { tools } = await client.listTools();
    const studioTool = tools.find((t) => t.name === 'cursor_studio');
    assert.ok(studioTool);
    assert.equal(studioTool._meta?.ui?.resourceUri, 'ui://starlight-cursor/studio.html');
    assert.equal(studioTool._meta?.['com.google.antigravity/ui']?.entrypoints?.length, 2);

    const appOnlyTools = tools.filter((t) => t.name.startsWith('ui_'));
    assert.equal(appOnlyTools.length, 9);
    assert.ok(appOnlyTools.some((t) => t.name === 'ui_reveal_extension_dir'));
    for (const t of appOnlyTools) {
      assert.deepEqual(t._meta?.ui?.visibility, ['app'], `${t.name} must be app-only`);
    }

    // 3. cursor_status
    const statusRes = await client.callTool({ name: 'cursor_status', arguments: { probeNative: true } });
    assert.ok(!statusRes.isError);
    const status = JSON.parse(statusRes.content[0].text);
    assert.equal(status.product, 'agy-starlight-cursor');
    if (process.platform === 'darwin') {
      assert.equal(status.native.helperBuilt, true);
    }

    // 4. ui_update_settings persists cleanly
    const updatedRes = await client.callTool({
      name: 'ui_update_settings',
      arguments: { cursorSize: 64, cursorVariant: 'mini', reducedMotion: true },
    });
    assert.ok(!updatedRes.isError);
    const updated = JSON.parse(updatedRes.content[0].text);
    assert.equal(updated.config.cursorSize, 64);
    assert.equal(updated.config.cursorVariant, 'mini');
    assert.equal(updated.config.reducedMotion, true);

    // 5. Pause -> block -> Resume flow
    const pausedRes = await client.callTool({ name: 'cursor_pause', arguments: {} });
    assert.equal(JSON.parse(pausedRes.content[0].text).paused, true);

    const blockedRes = await client.callTool({ name: 'native_apps', arguments: {} });
    assert.equal(blockedRes.isError, true);
    assert.equal(JSON.parse(blockedRes.content[0].text).error, 'paused');

    const resumedRes = await client.callTool({ name: 'ui_resume', arguments: {} });
    assert.equal(JSON.parse(resumedRes.content[0].text).paused, false);

    // 6. Security denial checks
    const denyTerm = await client.callTool({
      name: 'native_observe',
      arguments: { bundleId: 'com.apple.Terminal' },
    });
    assert.equal(denyTerm.isError, true);
    assert.equal(JSON.parse(denyTerm.content[0].text).error, 'target_denied');

    const denyLs = await client.callTool({
      name: 'chrome_open_tab',
      arguments: { url: 'http://127.0.0.1:5387/healthz' },
    });
    assert.equal(denyLs.isError, true);
    assert.equal(JSON.parse(denyLs.content[0].text).error, 'control_plane_denied');
  } finally {
    await client.close().catch(() => {});
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
