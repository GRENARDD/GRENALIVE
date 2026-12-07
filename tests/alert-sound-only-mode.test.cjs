const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const path=require('node:path');
const read=name=>readFileSync(path.join(__dirname,'..',name),'utf8');
const panel=read('alerts.html'),backend=read('server.mjs'),overlay=read('afterglow-overlay.html'),studio=read('afterglow-studio.html'),custom=read('assets/custom-alert-renderer.js'),desktop=read('control-center.js');
test('sound-only mode is exposed in Alerts and persisted per GREÑA profile',()=>{
 assert.match(panel,/id="grenaSoundOnlyMode"/);
 assert.match(panel,/soundOnly=byId\('grenaSoundOnlyMode'\)/);
 assert.match(panel,/settings\.soundOnly=soundOnly\.checked/);
 assert.match(backend,/soundOnly:x\.soundOnly===true/);
 assert.match(backend,/soundOnly:false/);
});
test('Afterglow OBS overlay keeps event audio but skips visual scenes in sound-only mode',()=>{
 assert.match(overlay,/soundOnly:src\.soundOnly===true/);
 assert.match(overlay,/if\(cfg\.soundOnly\)\s*\{/);
 assert.match(overlay,/const canSound=!cfg\.soundOnly&&cfg\.soundEnabled/);
 assert.match(overlay,/root\.replaceChildren\(\);/);
 assert.match(desktop,/if\(d\.type==='alert'\)playDesktopAlertSound\(d\.alert\)/);
 assert.match(desktop,/desktopAlertAudioSettings\.audioFiles\?\.\[key\]/);
 assert.match(overlay,/soundOnly:cfg\.soundOnly/);
 assert.match(overlay,/soundEnabled:!cfg\.soundOnly&&cfg\.soundEnabled/);
});
test('custom alert sound-only mode suppresses its visual and TTS but retains configured audio',()=>{
 assert.match(custom,/if\(options\.soundOnly\)root\.replaceChildren\(\);\s*else root\.replaceChildren\(stage\)/);
 assert.match(custom,/src&&a\.playAudio!==false&&options\.soundEnabled!==false/);
 assert.match(custom,/!options\.soundOnly&&a\.tts===true/);
 assert.match(custom,/durationMs:options\.soundOnly\?900/);
});
test('Afterglow Studio preserves the mode when saving other alert settings',()=>{
 assert.match(studio,/let soundOnlyMode=false/);
 assert.match(studio,/soundOnly:soundOnlyMode/);
 assert.match(studio,/soundOnlyMode=v\.soundOnly===true/);
});
