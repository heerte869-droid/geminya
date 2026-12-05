import { mkdir, writeFile, copyFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'darwin') {
  console.log('Starlight Cursor native helper requires macOS; skipping native build on ' + process.platform);
  process.exit(0);
}

const HELPER_SOURCES = [
  'SkyLight.swift',
  'Overlay.swift',
  'Security.swift',
  'Core.swift',
  'Actions.swift',
  'main.swift',
];

const build = path.join(root, 'native', 'build');
const app = path.join(build, 'Starlight Cursor.app');
const contents = path.join(app, 'Contents');
await mkdir(path.join(contents, 'MacOS'), { recursive: true });
await mkdir(path.join(contents, 'Resources'), { recursive: true });

const cache = path.join(build, 'module-cache');
await mkdir(cache, { recursive: true });
const env = {
  ...process.env,
  CLANG_MODULE_CACHE_PATH: cache,
  SWIFT_MODULECACHE_PATH: cache,
};
const deploymentTarget =
  process.arch === 'arm64' ? 'arm64-apple-macosx14.0' : 'x86_64-apple-macosx14.0';

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited ${result.status}`);
}

const helperBin = path.join(contents, 'MacOS', 'starlight-helper');
run('/usr/bin/xcrun', [
  'swiftc',
  '-target',
  deploymentTarget,
  '-swift-version',
  '5',
  '-O',
  '-module-cache-path',
  cache,
  '-framework',
  'AppKit',
  '-framework',
  'ApplicationServices',
  '-framework',
  'ScreenCaptureKit',
  '-framework',
  'Vision',
  '-framework',
  'CoreML',
  '-framework',
  'UniformTypeIdentifiers',
  ...HELPER_SOURCES.map((f) => path.join(root, 'native', f)),
  '-o',
  helperBin,
]);

await writeFile(
  path.join(contents, 'Info.plist'),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.antigravity.starlight-cursor.helper</string>
<key>CFBundleName</key><string>Starlight Cursor Helper</string>
<key>CFBundleDisplayName</key><string>Starlight Cursor Helper</string>
<key>CFBundleExecutable</key><string>starlight-helper</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>1.1.0</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
<key>NSHighResolutionCapable</key><true/>
<key>NSScreenCaptureUsageDescription</key><string>Only explicitly authorized target-window screenshots are captured for your requested task.</string>
<key>NSAccessibilityUsageDescription</key><string>Observe and control only applications explicitly approved for your task.</string>
</dict></plist>
`
);

for (const file of ['cursor-starlight-mini.png', 'cursor-starlight-large.png', 'THIRD_PARTY_NOTICES.md']) {
  await copyFile(path.join(root, 'native', file), path.join(contents, 'Resources', file));
}

run('/usr/bin/codesign', [
  '--force',
  '--sign',
  '-',
  '--identifier',
  'local.antigravity.starlight-cursor.helper',
  app,
]);

const fixtureApp = path.join(build, 'Starlight Cursor Fixture.app');
const fixtureContents = path.join(fixtureApp, 'Contents');
await mkdir(path.join(fixtureContents, 'MacOS'), { recursive: true });
run('/usr/bin/xcrun', [
  'swiftc',
  '-target',
  deploymentTarget,
  '-swift-version',
  '5',
  '-O',
  '-module-cache-path',
  cache,
  '-framework',
  'AppKit',
  path.join(root, 'native', 'fixture', 'main.swift'),
  '-o',
  path.join(fixtureContents, 'MacOS', 'starlight-cursor-fixture'),
]);

await writeFile(
  path.join(fixtureContents, 'Info.plist'),
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.antigravity.starlight-cursor.fixture</string>
<key>CFBundleName</key><string>Starlight Cursor Fixture</string>
<key>CFBundleExecutable</key><string>starlight-cursor-fixture</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
`
);

run('/usr/bin/codesign', [
  '--force',
  '--sign',
  '-',
  '--identifier',
  'local.antigravity.starlight-cursor.fixture',
  fixtureApp,
]);

console.log(`Built local ad-hoc signed helper: ${path.relative(root, app)}`);
console.log(`Built disposable fixture: ${path.relative(root, fixtureApp)}`);

const selfTest = spawnSync(helperBin, ['--self-test'], { encoding: 'utf8' });
if (selfTest.status !== 0) {
  throw new Error(`Native helper --self-test failed: ${selfTest.stderr || selfTest.stdout}`);
}
console.log(`Native self-test passed: ${selfTest.stdout.trim()}`);
