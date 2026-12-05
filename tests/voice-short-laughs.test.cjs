'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const chat=readFileSync(join(__dirname,'..','chat.html'),'utf8');
const begin='// GRENA_VOICE_SHORT_LAUGHS_BEGIN';
const end='// GRENA_VOICE_SHORT_LAUGHS_END';
const start=chat.indexOf(begin),stop=chat.indexOf(end,start);
assert.ok(start>=0 && stop>start,'voice-only laughter reducer must exist in chat.html');
const fn=runInNewContext(chat.slice(start+begin.length,stop)+'\nshortenRepeatedLaughsForVoice',{}, {timeout:1000});

test('repeated laughter is removed before sending text to TTS',()=>{
 for(const [input,expected] of [
  ['jajajajajajajaja',''],
  ['JAJAJAJAJAJA',''],
  ['jajaja',''],
  ['JEJEJEJEJE',''],
  ['Jijijijijiji',''],
  ['hahahahahaha',''],
  ['JAAAAAAJAAAJAAAA',''],
  ['kkkkkkkkk',''],
  ['xdddddddd',''],
  ['xdxdxdxd',''],
  ['JA JA JA JA JA',''],
  ['Me mató jajajajajajajaja ese clip','Me mató ese clip'],
  ['Qué pasó? jejejejeje!','Qué pasó?!'],
 ])assert.equal(fn(input),expected,input);
});

test('ordinary words, short non-repeated laughs, links, tags, emoji and names are unchanged',()=>{
 for(const input of [
  'Hola gente, mañana jugamos Minecraft',
  'Muy buena esa, ',
  'jeje',
  'xd',
  'klk jajaja24',
  'ojalá que funcione',
  '@jajajajajajaja hola',
  '#jajajajaja reaccion',
  'https://jajajajajaja.com/test',
  'www.jajajajajaja.com',
  'Reí un montón 😂😂😂',
  '123456789012345',
  'Greña RD',
 ]) assert.equal(fn(input),input,input);
});

test('laugh compression only touches the TTS message copy, never the visual chat',()=>{
 assert.match(chat,/const humanText=stripStickerAndInternalCodes\(m\.text\|\|''\)/);
 assert.match(chat,/let text=isFishVoiceSelected\(\)\s*\?\s*stripEmojisForVoice\(humanText\)\s*:\s*cleanTextForVoice\(humanText\);/);
 assert.match(chat,/function prepareMeaningfulVoiceText\(/);
 assert.match(chat,/function prepareMeaningfulVoiceText\([\s\S]*?shortenRepeatedLaughsForVoice\(/);
 assert.match(chat,/text=prepareMeaningfulVoiceText\(text\);/);
 assert.match(chat,/insertVoiceByPriority\(\{\s*\.\.\.m,\s*text\s*\}\)/);
 assert.doesNotMatch(chat.slice(start,stop),/m\.text\s*=/);
 assert.match(chat,/audio\.playbackRate = 1/);
});
