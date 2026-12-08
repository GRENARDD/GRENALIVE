'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join } = require('node:path');
const vm = require('node:vm');
const root = join(__dirname, '..');
const read = path => readFileSync(join(root, path), 'utf8');

test('Alertas Horizontal retains the uploaded HTML, CSS, built-in sounds and persistent last event', () => {
  const html = read('alertas-horizontal-pro.html').replace(/\r\n/g, '\n');
  const css = html.match(/<style>[\s\S]*?<\/style>/)?.[0] || '';
  assert.match(html, /applySharedAlertSettings/); // La tarjeta conserva su HTML original y comparte la configuración de sonidos.
  assert.equal(createHash('sha256').update(css).digest('hex'), '581f01bffcff7e10b15f52b8e37ec3ee716db20c69df6095f0b14abfd8315b0d', 'uploaded CSS must remain unchanged');
  assert.match(html, /const SND = \{/);
  assert.match(html, /function chime\(type, tier\)/);
  assert.match(html, /new \(window\.AudioContext\|\|window\.webkitAudioContext\)\(\)/);
  assert.match(html, /localStorage\.setItem\(KEY, JSON\.stringify\(g\)\)/);
  assert.match(html, /Restaurar el último evento al recargar/);
  assert.match(html, /clearTimeout\(busy\); busy = setTimeout\(\(\) => show\(g\), 360\)/);
  assert.doesNotMatch(html, /setTimeout\([^\n]*(?:hide|remove|clear).*scene/i);
  const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m => m[1]).filter(x => x.trim());
  assert.equal(script.length, 1);
  for (const code of script) new vm.Script(code, { filename:'alertas-horizontal-pro.html' });
});

test('Permanent horizontal card shares custom sounds, per-event volume and restore-to-default settings', () => {
  const html = read('alertas-horizontal-pro.html');
  const panel = read('alerts.html');
  assert.match(html, /fetch\('\/api\/afterglow-settings'/);
  assert.match(html, /type==='like'\?'likes':type/);
  assert.match(html, /cfg\.audioFiles\?\.\[key\]/);
  assert.match(html, /new Audio\(sharedUrl\)/);
  assert.match(html, /cfg\.eventLevels\?\.\[key\]/);
  assert.match(html, /\['both','horizontal'\]/);
  assert.match(html, /d\.type==='afterglow-settings'/);
  assert.match(panel, /grenaSoundResetAll/);
  assert.match(panel, /keys\.forEach\(k=>\{settings\.audioFiles\[k\]=''\}\)/);
  assert.match(panel, /Todos los eventos recuperaron sus sonidos originales/);
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m=>m[1]).filter(x=>x.trim());
  for (const code of scripts) new vm.Script(code, {filename:'alertas-horizontal-pro.html'});
});

test('Horizontal alert bridge maps all GREÑA platform events to the source event names', () => {
  const overlay = read('multichat-overlay.html');
  for (const token of ["event==='cheer'","event==='gift'","event==='raid'","event==='like'","event==='sub'","'follow'","'share'","type='gift'"]) {
    assert.ok(overlay.includes(token), 'missing event mapping: '+token);
  }
  assert.match(overlay, /sendHorizontalAlert\(\{/);
  assert.match(overlay, /gift='Bits'/);
  assert.match(overlay, /final:true/);
  assert.match(overlay, /alertsHorizontalPending\.length>=100/);
  assert.match(overlay, /u\.searchParams\.set\('clean','1'\)/);
  assert.match(overlay, /if\(OBS_ACCESS\)u\.searchParams\.set\('obs',OBS_ACCESS\)/);
  assert.match(overlay, /alertsHorizontalFrame\.style\.display=alertsHorizontal\?'block':'none'/);
  const html = read('multichat-overlay.html');
  const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m => m[1]).filter(x=>x.trim());
  for (const code of script) new vm.Script(code,{filename:'multichat-overlay.html'});
});
