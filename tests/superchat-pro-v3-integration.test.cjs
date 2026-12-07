'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const vm = require('node:vm');
const root = join(__dirname, '..');
const read = path => readFileSync(join(root, path), 'utf8');

test('Super Chat PRO preserves its source OBS design and delegates speech to GREÑA general chat', () => {
  const widget = read('superchat-pro-v3.html');
  const overlay = read('multichat-overlay.html');
  const settings = read('widgets.html');
  const server = read('server.mjs');
  const chatServer = read('chat-server.mjs');
  const normalizedWidget = widget.replace(/\r\n/g, '\n');
  const originalCss = normalizedWidget.match(/<style>[\s\S]*?<\/style>/)?.[0] || '';
  assert.equal(createHash('sha256').update(originalCss).digest('hex'), '715be466691d3720e82ba8064569c9fd6469f1d68e7e0b7e505d2a85b2926720', 'the uploaded HTML style block must remain byte-for-byte unchanged');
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
  assert.match(overlay, /source\.isPaid\|\|source\.paidKind==='superchat'/);
  assert.match(overlay, /d\.type==='alert'&&d\.alert/);
  assert.match(overlay, /source\.action\|\|source\.text\|\|source\.message/);
  assert.match(overlay, /event==='gift'/);
  assert.match(overlay, /event==='cheer'/);
  assert.match(overlay, /event==='sub'/);
  assert.match(overlay, /message\.amountLabel=amountLabel/);
  assert.doesNotMatch(settings, /option value="superchat">★ Super Chat · dorado/);
  assert.match(server, /'\/superchat-pro-v3\.html'/);
  assert.match(server, /function broadcastChat\(payload\)/);
  assert.match(server, /broadcastChat\(\{type:'alert',alert:a\}\)/);
  assert.match(overlay, /id="alertsHorizontalFrame"/);
  assert.match(overlay, /new URL\('\/alertas-horizontal-pro\.html',location\.origin\)/);
  assert.match(overlay, /sendHorizontalAlert\(/);
  assert.match(overlay, /const isEventAlert=\(cfg\.theme==='superchat'\|\|cfg\.theme==='alertas-horizontal'\)/);
  assert.match(overlay, /localStorage/);
  assert.match(settings, /option value="alertas-horizontal">🔔 Alertas Horizontal/);
  assert.match(server, /'\/alertas-horizontal-pro\.html'/);
  assert.match(chatServer, /'alertas-horizontal'\]\.includes\(v\)/);
  for (const file of ['multichat-overlay.html','superchat-pro-v3.html']) {
    const html = read(file);
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(match => match[1]).filter(code => code.trim());
    assert.ok(scripts.length, file+' must contain an inline script');
    for (const code of scripts) new vm.Script(code, { filename: file });
  }
});
