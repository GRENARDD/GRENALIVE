import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../chat-server.mjs',import.meta.url),'utf8');
const chat=readFileSync(new URL('../chat.html',import.meta.url),'utf8');

test('TikTok follower status is read from nested connector envelopes',()=>{
  const start=source.indexOf('function getTikTokFollowerStatus(data, user) {');
  const stop=source.indexOf('function getTikTokSubscriberStatus',start);
  assert.ok(start>=0&&stop>start,'TikTok follower status parser is missing');
  const scope={};
  runInNewContext(source.slice(start,stop)+';this.read=getTikTokFollowerStatus',scope);
  assert.equal(scope.read({data:{user:{followRole:1}}},{}),true);
  assert.equal(scope.read({data:{data:{user:{followRole:2}}}},{}),true);
  assert.equal(scope.read({data:{user:{isFollower:true}}},{}),true);
  // TikTok WebcastChatMessage.UserIdentity is the authoritative relation to the LIVE creator.
  assert.equal(scope.read({userIdentity:{isFollowerOfAnchor:true}},{}),true);
  assert.equal(scope.read({userIdentity:{isFollowerOfAnchor:false}},{}),false);
  assert.equal(scope.read({UserIdentity:{isMutualFollowingWithAnchor:true}},{}),true);
  assert.equal(scope.read({data:{userIdentity:{isFollowerOfAnchor:true}}},{}),true);
  assert.equal(scope.read({data:{userIdentity:{isFollowerOfAnchor:false}}},{}),false);
  assert.equal(scope.read({data:{user:{followRole:0}}},{}),false);
  assert.equal(scope.read({data:{data:{userInfo:{followInfo:{followStatus:1}}}}},{}),true);
  assert.equal(scope.read({data:{data:{authorInfo:{followStatus:'FOLLOW_STATUS_FOLLOWING'}}}},{}),true);
  assert.equal(scope.read({data:{userInfo:{followStatus:'FOLLOW_STATUS_NOT_FOLLOW'}}},{}),false);
  assert.equal(scope.read({data:{isFollower:false,data:{userInfo:{followInfo:{followStatus:1}}}}},{}),true,'positive nested follow metadata must override a stale outer false flag');
  assert.equal(scope.read({data:{isFollowing:false,data:{authorInfo:{followStatus:'FOLLOW_STATUS_FOLLOWING'}}}},{}),true,'positive nested enum must override an outer false flag');
  assert.equal(scope.read({data:{userInfo:{}}},{}),null);
  assert.equal(scope.read({data:{user:{}}},{}),null);
});

test('Follow events cache both normalized username and stable user ID',()=>{
  assert.ok(source.includes('data?.data?.user?.uniqueId'));
  assert.match(source,/tiktokUsers\.set\(key,cached\)/);
  assert.match(source,/tiktokUsers\.set\('id:'\+rawUserId,cached\)/);
  assert.ok(source.includes('tiktokUsers.get(idKey)'));
});

test('A follower role learned from a follow event is preserved when chat omits role metadata',()=>{
  assert.match(source,/oldByUsername\?\.isFollower===true\|\|oldById\?\.isFollower===true/);
  assert.match(source,/const idKey=chat\.userId\?'id:'\+String\(chat\.userId\):''/);
});

test('TikTok follower-only voice reads unknown status but blocks confirmed non-followers',()=>{
  assert.match(chat,/if\(platform === 'tiktok'\) return m\.isFollower !== false;/);
  assert.match(chat,/return m\.isFollower === true;/,'other platforms retain strict follower filtering');
  const branch=chat.match(/if\(mode === 'followers'\)\{([\s\S]*?)\n  \}/);
  assert.ok(branch,'voice follower filter is missing');
  const allowed=new Function('platform','m',branch[1]);
  assert.equal(allowed('tiktok',{isFollower:true}),true);
  assert.equal(allowed('tiktok',{isFollower:false}),false);
  assert.equal(allowed('tiktok',{isFollower:null}),true);
  assert.equal(allowed('tiktok',{}),true);
  assert.equal(allowed('twitch',{isFollower:null}),false);
});


test('TikTok chat text extractor handles deeply wrapped connector envelopes',()=>{
  const start=source.indexOf('function tiktokChatRecords(data){');
  const stop=source.indexOf('function extractTikTokChat(data) {',start);
  assert.ok(start>=0&&stop>start,'TikTok nested payload helpers are missing');
  const scope={};
  runInNewContext(source.slice(start,stop)+';this.read=tiktokDeepCommentText',scope);
  assert.equal(scope.read({payload:{data:{data:{content:{text:'mensaje anidado'}}}}}),'mensaje anidado');
  assert.equal(scope.read({data:{chatMessage:{text:'otro mensaje'}}}),'otro mensaje');
  assert.equal(scope.read({data:{user:{nickname:'No debe leerse como comentario'}}}),'');
});
