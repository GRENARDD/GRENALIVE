'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const root = join(__dirname, '..');
const read = path => readFileSync(join(root, path), 'utf8');

test('6.0.20 remains the previous stable release and 6.0.22 is the next guarded release', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  const build = read('.github/workflows/grena-desktop-from-kit.yml');
  const release = read('.github/workflows/grena-release-v6020.yml');
  const upgrade = read('desktop-build/verify-upgrade-6019-to-6020.ps1');
  const previousRelease = read('.github/workflows/grena-release-v6019.yml');
  for (const value of [pkg.version, lock.version, lock.packages[''].version]) {
    assert.ok(['0.22','0.22-rc.1','0.22.0-rc.1','6.0.22-rc.1','6.0.22','6.0.23-rc.1','6.0.23'].includes(value));
  }
  assert.ok(build.includes('Verify official GREÑA Live 6.0.22 version on main'));
  assert.ok(build.includes('GRENA-LIVE-Installer-Windows-v6.0.22'));
  assert.ok(build.includes('GRENA-LIVE-RC-0.22-Windows'));
  assert.match(build,/Verify installed upgrade from GREÑA 6\.0\.20 to 6\.0\.22 preserves user data\s*\n\s*if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.ok(release.includes("VERSION: '6.0.20'"));
  assert.ok(release.includes('gh release create'));
  assert.ok(release.includes('GRENA-LIVE-Installer-Windows-v6.0.20'));
  assert.ok(upgrade.includes("$oldVersion='6.0.19'"));
  assert.ok(upgrade.includes("$newVersion='6.0.20'"));
  assert.ok(upgrade.includes('6.0.19 -> 6.0.20'));
  assert.ok(previousRelease.includes("VERSION: '6.0.19'"));
  assert.match(release,/interpretación local/i);
  assert.ok(release.includes('Solo sonidos'));
  assert.ok(release.includes('Tarjeta permanente'));
  assert.ok(release.includes('TOP 5'));
  assert.ok(release.includes('alertas-tarjeta.html'));
  assert.ok(release.includes('Multichat incorpora sonido independiente'));
  assert.ok(release.includes('Twitch y YouTube mantienen sus contadores'));
});
