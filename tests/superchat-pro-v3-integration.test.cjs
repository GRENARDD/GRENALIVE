'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const root = join(__dirname, '..');
const read = path => readFileSync(join(root, path), 'utf8');

test('Super Chat PRO preserves its source OBS design and delegates speech to GREÑA general chat', () => {
  const widget = read('superchat-pro-v3.html');
  const overlay = read('multichat-overlay.html');
  const settings = read('widgets.html');
  const server = read('server.mjs');
  assert.match(widget, /body\.overlay #panel\{display:none\}/);
  for (const token of ['.sc{', '.p-tiktok{', '.p-youtube{', '.p-kick{', '.p-twitch{', '.t-vip{', '.t-epic{', '@keyframes spin', '@keyframes scIn', '@keyframes scOut']) {
    assert.ok(widget.includes(token), 'missing source visual rule: '+token);
  }
  assert.match(widget, /window\.GrenaSuperChat=\{\s*push,/);
  assert.doesNotMatch(widget, /speechSynthesis|SpeechSynthesisUtterance|voiceDone|grena:voice-end|id="tts"|id="voice"|id="rate"/i);
  assert.match(widget, /id="sound"/);
  assert.match(overlay, /id="superChatFrame"/);
  assert.match(overlay, /new URL\('\/superchat-pro-v3\.html',location\.origin\)/);
  assert.match(overlay, /u\.searchParams\.set\('overlay','1'\)/);
  assert.match(overlay, /type:'grena-superchat',message/);
  assert.match(overlay, /if\(cfg\.theme==='superchat'\)/);
  assert.match(overlay, /d\.isPaid\|\|d\.paidKind==='superchat'/);
  assert.match(overlay, /message\.amountLabel=String\(d\.displayAmount\)/);
  assert.match(settings, /option value="superchat">★ Super Chat PRO/);
  assert.match(server, /'\/superchat-pro-v3\.html'/);
});
