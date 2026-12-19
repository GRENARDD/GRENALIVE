'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const source=readFileSync(join(process.cwd(),'server.mjs'),'utf8');
const match=source.match(/function startTwitchViewerPolling\(\)\s*\{[\s\S]*?\n\}/);
assert.ok(match,'startTwitchViewerPolling must exist');

function runPolling({prefs={},login='grena_rd',timer=0}={}){
 const calls=[],cleared=[];
 const sandbox={
  twitchViewerTimer:timer,
  autoPrefs:{counterTwitchEnabled:false,counterTwitch:'',...prefs},
  twitchCfg:login?{login}:null,
  clearInterval:id=>cleared.push(id),
  connectCounterTwitch:value=>{calls.push(value);return Promise.resolve({pending:false})},
  console:{warn(){}}
 };
 const fn=vm.runInNewContext('('+match[0]+')',sandbox);
 fn();
 return {calls,cleared};
}

test('Twitch polling uses the configured counter channel and clears the legacy account poll',()=>{
 const result=runPolling({prefs:{counterTwitchEnabled:true,counterTwitch:'https://www.twitch.tv/grena_rd'},timer:42});
 assert.deepEqual(result.calls,['https://www.twitch.tv/grena_rd']);
 assert.deepEqual(result.cleared,[42]);
});

test('Twitch polling falls back to the authorized Twitch account when no counter channel is configured',()=>{
 const result=runPolling({prefs:{counterTwitchEnabled:false,counterTwitch:''},login:'grena_rd'});
 assert.deepEqual(result.calls,['grena_rd']);
});

test('Twitch polling does not start without a configured channel or authorized account',()=>{
 const result=runPolling({prefs:{counterTwitchEnabled:false,counterTwitch:''},login:''});
 assert.deepEqual(result.calls,[]);
});
