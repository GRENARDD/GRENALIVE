import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const chat=src('chat.html'), bridge=src('chat-server.mjs'), upd=src('desktop-build/fix_official_updates.py');
test('Live Fish playback buffers the complete MP3 before playing to avoid progressive decoder glitches',()=>{
  assert.doesNotMatch(chat,/startFishProgressivePlayback/);
  assert.doesNotMatch(chat,/MediaSource\.isTypeSupported\('audio\/mpeg'\)/);
  const playback=chat.slice(chat.indexOf('async function speakFishMessage('),chat.indexOf('function speakNext()',chat.indexOf('async function speakFishMessage(')));
  assert.match(playback,/fetchFishAudioBlob\(spokenText,modelId,activeFishAbortController\)/);
  assert.match(playback,/const audio = new Audio\(activeFishObjectUrl\)/);
  assert.match(playback,/audio\.onended = \(\) => finish\('',false\)/);
  assert.match(playback,/audio\.playbackRate = 1/);
  // Keep prefetch and the secure server-side streaming/cache path available.
  assert.match(chat,/function pumpFishPrefetch\(/);
  assert.match(bridge,/incoming\.stream===true && fish\.body/);
  assert.match(bridge,/for await\(const part of fish\.body\)/);
  assert.match(bridge,/fishAudioCachePut\(fishCacheKey,Buffer\.concat\(streamedParts,streamedBytes\)\)/);
  assert.match(bridge,/const audio=Buffer\.from\(await fish\.arrayBuffer\(\)/);
  const q=chat.slice(chat.indexOf('function queueVoice(m)'),chat.indexOf('/* =====================================================\n   HABLAR'));
  assert.ok(q.indexOf('speakNext();')<q.lastIndexOf('pumpFishPrefetch();'));
});
test('Fish credentials and generated audio remain isolated per GREÑA ID',()=>{
  assert.match(bridge,/String\(request\.headers\['x-grena-internal'\]\|\|'\'\)!==BRIDGE_TOKEN/);
  assert.match(bridge,/activeProfileId,\s*fishContext\.accounts\.map\(a=>a\.key\)\.sort\(\)/);
});
test('v6.0.17 update download displays progress, uses published full NSIS, preserves owner release gate',()=>{
  assert.match(upd,/disableDifferentialDownload=true/);
  assert.match(upd,/autoUpdater\.on\('download-progress'/);
  assert.match(upd,/setTitle\('GREÑA Live PRO · Descargando v'/);
  assert.match(upd,/setProgressBar\(percent\/100\)/);
  assert.match(upd,/autoUpdater\.on\('error'/);
  assert.match(upd,/\/api\/updates\/latest/);
  assert.match(upd,/state\?\.published===true/);
  assert.ok(upd.includes("pkg['version']=tag[1:] if tag else '6.0.17'"));
  assert.doesNotMatch(upd,/autoUpdater\.allowDowngrade=true/);
});

