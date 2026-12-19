'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const root = join(__dirname, '..');
const read = path => readFileSync(join(root, path), 'utf8');

test('6.0.16 historical release remains archived with original OBS Super Chat widget and voice-free overlay', () => {
  const pkg = JSON.parse(read('package.json'));
  const build = read('.github/workflows/grena-desktop-from-kit.yml');
  const release = read('.github/workflows/grena-release-v6015.yml');
  const upgrade = read('desktop-build/verify-upgrade-6015-to-6016.ps1');
  const widget = read('superchat-pro-v3.html');
  const horizontal = read('alertas-horizontal-pro.html');
  const overlay = read('multichat-overlay.html');
  assert.ok(['0.22','0.22-rc.1','0.22.0-rc.1','6.0.21','6.0.22-rc.1','6.0.22','6.0.23-rc.1','6.0.23'].includes(pkg.version));
  assert.ok(build.includes('Verify official GREÑA Live 6.0.22 version on main'));
  assert.ok(build.includes('GRENA-LIVE-Installer-Windows-v6.0.22'));
  assert.ok(release.includes("VERSION: '6.0.16'"));
  assert.ok(release.includes('gh release create'));
  assert.ok(upgrade.includes("$oldVersion='6.0.15'"));
  assert.ok(upgrade.includes("$newVersion='6.0.16'"));
  assert.ok(widget.includes('.t-epic'));
  assert.ok(!/speechSynthesis|SpeechSynthesisUtterance/.test(widget));
  assert.ok(overlay.includes('superchat-pro-v3.html'));
  assert.ok(overlay.includes('alertas-horizontal-pro.html'));
  assert.ok(horizontal.includes('const SND = {'));
});
