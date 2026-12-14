'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {makeLicensing}=require('../grena-licensing.mjs');

async function setup(){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'grena-owner-recovery-'));
  const licensing=await makeLicensing({
    cloud:false,
    dataDir:root,
    profileFile:(name,userId)=>path.join(root,'profiles',String(userId),name),
    activeUser:()=>null,
    readBody:async()=> '',
    remoteUrl:'https://licenses.example.test'
  });
  await licensing.attachCentralSession('local-owner',{
    token:'T'.repeat(40),
    user:{id:'central-owner',username:'grena_rd'},
    permanentAccess:true,
    license:null
  },'grena_rd');
  return {root,licensing};
}

test('owner/admin status remains available from the last verified cache during a Cloudflare outage',async()=>{
  const {root,licensing}=await setup();
  const originalFetch=global.fetch;
  try{
    const cached=await licensing.getCached('local-owner');
    cached.ownerStatusCheckedAt=0;
    global.fetch=async()=>{throw new Error('Cloudflare unavailable')};
    const state=await licensing.ownerStatus('local-owner');
    assert.equal(state.isOwner,true);
    assert.equal(state.isAdmin,true);
    assert.equal(state.offline,true);
    assert.equal((await licensing.getCached('local-owner')).permanentAccess,true);
  }finally{
    global.fetch=originalFetch;
    await fs.rm(root,{recursive:true,force:true});
  }
});

test('heartbeat refreshes permanent owner access and administrator visibility',async()=>{
  const {root,licensing}=await setup();
  const originalFetch=global.fetch;
  try{
    const cached=await licensing.getCached('local-owner');
    cached.permanentAccess=false;
    cached.administratorAccess=false;
    cached.ownerStatusCheckedAt=0;
    global.fetch=async()=>new Response(JSON.stringify({
      ok:true,registered:true,license:null,permanentAccess:true
    }),{status:200,headers:{'content-type':'application/json'}});
    await licensing.heartbeat('local-owner');
    const refreshed=await licensing.getCached('local-owner');
    assert.equal(refreshed.permanentAccess,true);
    assert.equal(refreshed.administratorAccess,true);
  }finally{
    global.fetch=originalFetch;
    await fs.rm(root,{recursive:true,force:true});
  }
});

test('owner Fish vault access is preserved when the license service URL is unavailable',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'grena-owner-fish-'));
  const licensing=await makeLicensing({
    cloud:false,
    dataDir:root,
    profileFile:(name,userId)=>path.join(root,'profiles',String(userId),name),
    activeUser:()=>null,
    readBody:async()=> '',
    remoteUrl:''
  });
  try{
    await licensing.attachCentralSession('local-owner',{
      token:'T'.repeat(40),
      user:{id:'central-owner',username:'grena_rd'},
      permanentAccess:true,
      license:null
    },'grena_rd');
    const fish=await licensing.getFishCredential('local-owner');
    assert.equal(fish.permanentAccess,true);
    assert.equal(fish.unavailable,true);
  }finally{
    await fs.rm(root,{recursive:true,force:true});
  }
});

test('Fish credential bridge refreshes owner status before reading the owner vault',()=>{
  const server=readServer();
  const start=server.indexOf("if(pathname==='/api/internal/fish-credential'");
  const end=server.indexOf("// La página de administración",start);
  assert.ok(start>=0&&end>start);
  const route=server.slice(start,end);
  assert.ok(route.indexOf('await licensing.ownerStatus(activeUserId)')<route.indexOf('await licensing.getFishCredential(activeUserId)'));
  assert.match(route,/ownerKeys:permanentAccess\?ownerFishKeys:\[\]/);
});
function readServer(){
  return require('node:fs').readFileSync(path.join(__dirname,'..','server.mjs'),'utf8');
}
