'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {normalizeFishNaturalOptions,prepareFishNaturalRequest}=require('../fish-natural-voice.cjs');

test('FREE is the default official Fish model and leaves plain text untouched',()=>{
  const input='¡Hola gente! ¿Cómo están?';
  const result=prepareFishNaturalRequest(input);
  assert.deepEqual(result,{text:input,params:{},model:'free'});
});
test('PRO is selected explicitly, and FREE cannot silently become paid',()=>{
  assert.deepEqual(normalizeFishNaturalOptions({model:'pro'}),{model:'pro'});
  for(const model of ['invalid','s2.1-pro','paid',null,0,{},[]])
    assert.deepEqual(normalizeFishNaturalOptions({model}),{model:'free'});
  const result=prepareFishNaturalRequest('Buenos días.',{model:'pro'});
  assert.equal(result.model,'pro');
  assert.deepEqual(result.params,{});
});
test('No emotion tags, extra punctuation, changes to capitalization or synthesizer controls',()=>{
  const message='¡VAMOOOS!!!...  ¿Qué pasó?  [emote] 123';
  for(const mode of ['free','pro']){
    const result=prepareFishNaturalRequest(message,{model:mode,style:'expressive',expressiveness:100,speed:1.5,naturalPauses:true,automaticEmotion:true,temperature:0.4});
    assert.equal(result.text,'¡VAMOOOS!!!... ¿Qué pasó? [emote] 123');
    assert.deepEqual(result.params,{});
    assert.equal(result.model,mode);
  }
});
test('Clean transport whitespace without changing spoken words',()=>{
  assert.equal(prepareFishNaturalRequest('   Hola, Sofía.   ',{model:'free'}).text,'Hola, Sofía.');
});

test('La integración transmite modelo PRO/FREE y MP3 sin modificar síntesis ni reproducción',()=>{
 const fs=require('node:fs'),path=require('node:path');
 const root=path.resolve(__dirname,'..');
 const server=fs.readFileSync(path.join(root,'chat-server.mjs'),'utf8');
 const ui=fs.readFileSync(path.join(root,'chat.html'),'utf8');
 assert.match(server,/prepareFishNaturalRequest\(text,\{model:incoming\.model\}\)/);
 assert.match(server,/'model':naturalSpeech\.model==='pro'\?'s2\.1-pro':'s2\.1-pro-free'/);
 assert.match(server,/JSON\.stringify\(\{text:naturalSpeech\.text,reference_id:referenceId,format:'mp3'\}\)/);
 assert.doesNotMatch(server,/FISH_AUDIO_MODEL/);
 assert.match(ui,/<select id="fishEngine">/);
 assert.match(ui,/<option value="free"/);
 assert.match(ui,/<option value="pro"/);
 assert.match(ui,/audio\.playbackRate = 1/);
 assert.doesNotMatch(ui,/getFishNaturalOptions|fishNaturalStyle|fishExpressiveness|fishNaturalSpeed|updateFishNaturalLabels/);
});

test('Repeated laughter is removed before Fish Audio synthesis, preserving the rest of the sentence',()=>{
  assert.equal(prepareFishNaturalRequest('jajajajajajajaja').text,'');
  assert.equal(prepareFishNaturalRequest('Me mató jajajajajajaja ese clip').text,'Me mató ese clip');
  assert.equal(prepareFishNaturalRequest('Qué pasó? kkkkk').text,'Qué pasó?');
});
