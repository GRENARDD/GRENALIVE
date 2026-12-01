'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const root = join(__dirname, '..');
const read = path => readFileSync(join(root, path), 'utf8');

test('6.0.16 release is gated on the original OBS Super Chat widget and voice-free overlay', () => {
  const pkg = JSON.parse(read('package.json'));
  const build = read('.github/workflows/grena-desktop-from-kit.yml');
  const release = read('.github/workflows/grena-release-v6015.yml');
  const upgrade = read('desktop-build/verify-upgrade-6015-to-6016.ps1');
  const widget = read('superchat-pro-v3.html');
  const overlay = read('multichat-overlay.html');
  assert.ok(['6.0.16','6.0.16-rc.1'].includes(pkg.version));
  assert.match(build, /Verify official GREÑA Live 6\.0\.16 version on main/);
  assert.match(build, /GRENA-LIVE-Installer-Windows-v6\.0\.16/);
  assert.match(release, /VERSION: '6\.0\.16'/);
  assert.match(release, /gh release create/);
  assert.match(upgrade, /oldVersion='6\.0\.15'/);
  assert.match(upgrade, /newVersion='6\.0\.16'/);
  assert.match(widget, /\.t-epic/);
  assert.doesNotMatch(widget, /speechSynthesis|SpeechSynthesisUtterance/);
  assert.match(overlay, /superchat-pro-v3\.html/);
});
