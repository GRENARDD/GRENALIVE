const ALLOWED_PLATFORMS = new Set(['tiktok','twitch','kick','youtube']);

export function normalizePhasmoChatMessage(input={}) {
  const platform=String(input.platform||'').trim().toLowerCase();
  const userId=String(input.userId||input.user_id||'').trim();
  const name=String(input.nickname||input.name||input.user||'').trim().slice(0,80);
  const text=String(input.text||input.message||'').trim().slice(0,4000);
  const avatar=String(input.avatar||'').trim();
  if(!ALLOWED_PLATFORMS.has(platform)||!userId||!name||!text)return null;
  const safeAvatar=/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[^\s]*)?$/i.test(avatar)?avatar:'';
  const messageId=String(input.messageId||input.message_id||input._historyId||input._historyCursor||'').trim();
  const sourceTimestamp=Number(input.receivedAt)||0;
  const receivedAt=sourceTimestamp>1e12?sourceTimestamp:Date.now();
  const eventId=messageId||`${platform}:${userId}:${text}:${receivedAt}`;
  return {platform,userId,name,text,avatar:safeAvatar,messageId:eventId,receivedAt};
}

export function voteIdentityKey(message={}) {
  const platform=String(message.platform||'').toLowerCase();
  const userId=String(message.userId||'').trim();
  return platform&&userId?`${platform}:${userId}`:'';
}

export function findPhasmoVoteWord(words,messageText,aliases={}) {
  const clean=t=>String(t||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  const text=' '+clean(messageText)+' ';
  let selected=null,position=-1;
  for(const word of words){
    for(const form of [word,aliases[word]].filter(Boolean)){
      const at=text.lastIndexOf(' '+clean(form)+' ');
      if(at>position){position=at;selected=word;}
    }
  }
  return selected;
}

export function applyPhasmoVote(votes,words,state,message,aliases={}) {
  if(state!=='activo')return {changed:false,reason:'paused'};
  const key=voteIdentityKey(message);
  if(!key)return {changed:false,reason:'identity'};
  const word=findPhasmoVoteWord(words,message.text,aliases);
  if(!word)return {changed:false,reason:'no-match'};
  if(votes.get(key)?.palabra===word)return {changed:false,reason:'same-vote'};
  votes.delete(key);
  votes.set(key,{nombre:message.name||message.nickname||message.user||'Usuario',palabra:word,plataforma:message.platform,userId:String(message.userId),avatar:String(message.avatar||'')});
  return {changed:true,key,word};
}

export function createPhasmoVoteBridge({queueLimit=1000,dedupeLimit=5000}={}) {
  let cursor=0;
  const queue=[];
  const seen=new Map();
  function push(input) {
    const message=normalizePhasmoChatMessage(input);
    if(!message)return null;
    const id=`${message.platform}:${message.messageId}`;
    if(seen.has(id))return null;
    seen.set(id,Date.now());
    while(seen.size>dedupeLimit)seen.delete(seen.keys().next().value);
    const item={...message,cursor:++cursor};
    queue.push(item);
    if(queue.length>queueLimit)queue.splice(0,queue.length-queueLimit);
    return item;
  }
  function read(after=0) {
    const n=Math.max(0,Math.trunc(Number(after)||0));
    return {messages:queue.filter(item=>item.cursor>n&&Date.now()-item.receivedAt<=10000),cursor};
  }
  return {push,read};
}
