import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('Solo sonidos reproduce el audio personalizado desde el panel GREÑA Live', async()=>{
  const app=await readFile(new URL('../control-center.js',import.meta.url),'utf8');
  assert.match(app,/fetch\('\/api\/afterglow-settings'/);
  assert.match(app,/if\(d\.type==='alert'\)playDesktopAlertSound\(d\.alert\)/);
  assert.match(app,/desktopAlertAudioSettings\.soundOnly/);
  assert.match(app,/desktopAlertAudioSettings\.audioFiles\?\.\[key\]/);
  assert.match(app,/desktopAlertAudioSettings\.eventLevels\?\.\[key\]/);
  assert.match(app,/await loadDesktopAlertAudioSettings\(\);connectCore\(\)/);
});

test('Solo sonidos acepta los seis eventos configurables del editor', async()=>{
  const app=await readFile(new URL('../control-center.js',import.meta.url),'utf8');
  for(const event of ['follow','gift','sub','raid','share','likes'])assert.ok(app.includes(event),`Falta el evento ${event}`);
  assert.match(app,/raw==='like'\|\|raw==='likes'\?'likes'/);
  assert.match(app,/raw==='subscription'\?'sub'/);\n  assert.doesNotMatch(app,/raw==='cheer'\?'sub'/);
});

test('OBS no reproduce audio cuando Solo sonidos está activo', async()=>{
  const overlay=await readFile(new URL('../afterglow-overlay.html',import.meta.url),'utf8');
  assert.match(overlay,/const canSound=!cfg\.soundOnly&&cfg\.soundEnabled/);
  assert.match(overlay,/if\(cfg\.soundOnly\)\{\s*root\.replaceChildren\(\);/);
});
