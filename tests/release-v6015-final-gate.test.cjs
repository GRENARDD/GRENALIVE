'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');
const read = path => readFileSync(join(root, path), 'utf8');

test('6.0.15 stable release includes Super Chat, independent platform controls, TikTok fallback and gated Windows publication', () => {
  const pkg = JSON.parse(read('package.json'));
  const chat = read('chat.html');
  const build = read('.github/workflows/grena-desktop-from-kit.yml');
  const release = read('.github/workflows/grena-release-v6014.yml');
  const upgrade = read('desktop-build/verify-upgrade-6014-to-6015.ps1');
  const compact = read('widget-compact.html');
  const overlay = read('multichat-overlay.html');

  assert.match(pkg.version, /^6\\.0\\.15(?:-rc\\.1)?$/, 'package must be stable 6.0.15 or the isolated PR preview 6.0.15-rc.1');
  assert.match(chat, /if\\(platform === 'tiktok'\\) return m\\.isFollower !== false/);
  assert.match(build, /Verify official GREÑA Live 6\\.0\\.15 version on main/);
  assert.match(build, /Verify installed upgrade from GREÑA 6\\.0\\.14 to 6\\.0\\.15 preserves user data/);
  assert.match(build, /GRENA-LIVE-Installer-Windows-v6\\.0\\.15/);
  assert.match(release, /VERSION: '6\\.0\\.15'/);
  assert.match(release, /gh run download/);
  assert.match(release, /gh release create/);
  assert.match(upgrade, /oldVersion='6\\.0\\.14'/);
  assert.match(upgrade, /newVersion='6\\.0\\.15'/);
  assert.match(compact, /Super Chat/);
  assert.match(compact, /enabledPlatforms/);
  assert.match(overlay, /enabledPlatforms/);
});
