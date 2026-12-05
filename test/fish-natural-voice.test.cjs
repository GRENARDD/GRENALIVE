'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {cleanSpokenChatText,prepareFishNaturalRequest}=require('../fish-natural-voice.cjs');
test('elimina emojis y secuencias compuestas',()=>{
 assert.equal(cleanSpokenChatText('Hola 😂👨‍👩‍👧‍👦 👍🏽 🇩🇴 mundo'),'Hola mundo');
 assert.equal(cleanSpokenChatText('😂🔥❤️'),'');
 assert.equal(cleanSpokenChatText('Hola 1️⃣ amigo'),'Hola amigo');
});
test('elimina risas repetidas para evitar sonidos artificiales en Fish Audio',()=>{
 assert.equal(cleanSpokenChatText('JAJAJAJAJA'),'');
 assert.equal(cleanSpokenChatText('Qué locura jajajajajaja 😂'),'Qué locura');
 assert.equal(cleanSpokenChatText('jajá'),'');
 assert.equal(cleanSpokenChatText('jaja'),'');
 assert.equal(cleanSpokenChatText('ja, ja'),'');
 assert.equal(cleanSpokenChatText('jejejeje'),'');
});
test('preserva texto normal y modelo de voz',()=>{
 assert.deepEqual(prepareFishNaturalRequest('Hola 😀, qué tal?',{model:'pro'}),{text:'Hola, qué tal?',params:{},model:'pro'});
 assert.equal(cleanSpokenChatText('Tengo 10 diamantes'),'Tengo 10 diamantes');
});
