'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');

const html=readFileSync(join(__dirname,'..','chat.html'),'utf8');
const begin='// GRENA_VOICE_CHAT_INTERPRETER_BEGIN';
const end='// GRENA_VOICE_CHAT_INTERPRETER_END';
const start=html.indexOf(begin),stop=html.indexOf(end,start);
assert.ok(start>=0&&stop>start,'local chat voice interpreter must exist');
const interpreter=runInNewContext(html.slice(start+begin.length,stop)+'\ninterpretChatForVoice',{}, {timeout:1000});

test('expands common Dominican Spanish chat abbreviations for TTS',()=>{
  for(const [input,expected] of [
    ['klk','qué lo qué'],
    ['KLK, gente','QUÉ LO QUÉ, gente'],
    ['qloq','qué lo qué'],
    ['q haces?','que haces?'],
    ['xq no viniste','porque no viniste'],
    ['pq estamos en directo','porque estamos en directo'],
    ['tmb voy','también voy'],
    ['toy ready','estoy ready'],
    ['tas bien?','estás bien?'],
    ['tamos activos','estamos activos'],
    ['dnd estas','dónde estas'],
    ['bn','bien'],
    ['ntp','no te preocupes'],
    ['xfa ayuda','por favor ayuda'],
    ['pa la partida','para la partida'],
    ['aki toy','aquí estoy'],
    ['vdd que sí','verdad que sí'],
    ['Bno, mañana','Bueno, mañana']
  ])assert.equal(interpreter(input),expected,input);
});

test('preserves normal Spanish, punctuation, accents, numbers and case',()=>{
  for(const input of [
    '¡Hola! ¿Cómo estás?',
    'GREÑA LIVE 6.0.17',
    'Minecraft 2026',
    'Mañana jugamos The Isle.',
    'No quiero cambiar el significado.',
    'JAJAJA, eso estuvo bueno 😂'
  ])assert.equal(interpreter(input),input,input);
});

test('does not rewrite usernames, hashtags, URLs or the letter k',()=>{
  for(const input of [
    '@klk_user gracias',
    '#klk',
    'https://example.com/klk?q=toy',
    'www.klk.com',
    'k 1000',
    'Greña_RD'
  ])assert.equal(interpreter(input),input,input);
});

test('the interpreter is local, runs only on the TTS copy and precedes the voice queue',()=>{
  assert.match(html,/const humanText=stripStickerAndInternalCodes\(m\.text\|\|''\)/);
  assert.match(html,/text=interpretVoiceTextAdaptive\\(text\\);\\s*text=prepareMeaningfulVoiceText\\(text\\);/);
  assert.match(html,/insertVoiceByPriority\(\{\s*\.\.\.m,\s*text\s*\}\)/);
  assert.doesNotMatch(html.slice(start,stop),/fetch\(|XMLHttpRequest|WebSocket|m\.text\s*=/);
});

test('switches to fast TTS under queue load and returns to interpretation automatically',()=>{
  const begin='let voiceInterpretationMode=';
  const start=html.indexOf(begin),end=html.indexOf('function interpretVoiceTextAdaptive',start);
  assert.ok(start>=0&&end>start,'adaptive mode controller must exist');
  const queue=[];
  const scope={voiceQueue:queue,interpretChatForVoice:value=>'interpreted:'+value};
  runInNewContext(html.slice(start,end)+'\nthis.refresh=refreshVoiceInterpretationMode;this.mode=()=>voiceInterpretationMode',scope,{timeout:1000});
  assert.equal(scope.refresh(),'interpretation');
  queue.push({},{},{});
  assert.equal(scope.refresh(),'fast','3 pending messages enable fast TTS');
  queue.pop();queue.pop();
  assert.equal(scope.refresh(),'interpretation','1 pending message restores interpretation');
  assert.equal(scope.mode(),'interpretation');
});

test('adaptive fast TTS skips only abbreviation expansion, not message cleanup or queueing',()=>{
  const begin='function interpretVoiceTextAdaptive(text){';
  const start=html.indexOf(begin),end=html.indexOf('// GRENA_VOICE_CHAT_INTERPRETER_END',start);
  assert.ok(start>=0&&end>start);
  const scope={voiceQueue:[{},{},{}],interpretChatForVoice:value=>'interpreted:'+value};
  runInNewContext(html.slice(start,end)+'\nthis.run=interpretVoiceTextAdaptive',scope,{timeout:1000});
  assert.equal(scope.run('klk'),'klk');
  scope.voiceQueue.length=0;
  assert.equal(scope.run('klk'),'interpreted:klk');
});
