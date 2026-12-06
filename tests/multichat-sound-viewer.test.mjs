import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const [server, chatServer, overlay, widgets] = await Promise.all([
  read('../server.mjs'),
  read('../chat-server.mjs'),
  read('../multichat-overlay.html'),
  read('../widgets.html')
]);

test('a chat bridge disconnect does not zero independent Twitch or YouTube audience counters', () => {
  assert.match(server, /if\(!\['starvios','twitch','youtube'\]\.includes\(p\)\)setViewers\(p,0,'desconectado por bridge'\)/);
});

test('Twitch uses one audience poll when a specific counter channel is configured', () => {
  assert.match(server, /if\(!twitchCfg\|\|twitchViewerRefreshing\|\|counterTwitchLogin\)return/);
});

test('an absent Twitch viewer count is not interpreted as zero', () => {
  assert.match(server, /rawCount!==null&&rawCount!==undefined&&rawCount!==''&&Number\.isFinite\(Number\(rawCount\)\)/);
  assert.match(server, /viewerMeta\.twitch\.zeroHits=0;\s*markTwitchViewerUnavailable\('Twitch Helix · respuesta sin cifra verificable'\)/);
});

test('Twitch API failures expire the last good count instead of presenting it as fresh', () => {
  assert.match(server, /Date\.now\(\)-lastGoodAt>=90000/);
  assert.match(server, /meta\.available=false/);
});

test('multichat sound settings are persisted per GREÑA profile', () => {
  assert.match(chatServer, /MULTICHAT_SETTINGS_FILE=activeProfileId\?join\(PROFILES_DIR,activeProfileId,'chat-settings\.json'\)/);
  assert.match(chatServer, /messageSoundEnabled:true,messageSoundStyle:'pop',messageSoundVolume:22,messageSoundFile:''/);
  assert.match(chatServer, /messageSoundFile/);
  assert.match(chatServer, /custom-alerts/);
  assert.match(chatServer, /A-Za-z0-9_-\{10,80\}/);
});

test('multichat overlay plays only new chat messages and deduplicates them', () => {
  assert.match(overlay, /playedMessageSoundIds\.has\(id\)/);
  assert.match(overlay, /if\(d\.type==='chat'\)playMessageSound\(d\)/);
});

test('uploaded chat sounds carry the private OBS token in cloud mode', () => {
  assert.match(overlay, /file\+\(OBS_ACCESS\?'\?obs='/);
});

test('the Multichat control panel exposes enable, style, volume, preview and upload controls', () => {
  for (const id of [
    'mcMessageSoundEnabled',
    'mcMessageSoundStyle',
    'mcMessageSoundVolume',
    'mcMessageSoundPreview',
    'mcMessageSoundUpload',
    'mcMessageSoundReset'
  ]) assert.ok(widgets.includes(id), `missing control: ${id}`);
});
