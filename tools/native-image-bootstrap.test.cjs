'use strict';
// Full frontend model, synthetic bootstrap envelopes, virtual clock and inert storage.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const sourceId='nh_'+'a'.repeat(64),revision='b'.repeat(64),assetId='ni_'+'c'.repeat(64);
const now=Date.UTC(2026,10,1),noop=()=>{};
function fixture() {
  const writes=[],calls=[];
  class Clock extends Date {static now(){return now;}}
  const source={id:sourceId,engine:'codex',nativeId:'synthetic-native',project:'C:/synthetic/image',sourceRevision:revision};
  const session={id:'synthetic-image',engine:'codex',nativeId:source.nativeId,nativeIds:{codex:source.nativeId},project:source.project,nativeHistories:{codex:source},messages:[]};
  const MH={emit:noop,on:noop,state:{route:{name:'home'}},api:{get:route=>{calls.push(route);throw Error('NO_NETWORK');}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../v05/js/model.js'),'utf8'),{window:{MH},document:{addEventListener:noop},Date:Clock,localStorage:{getItem:()=>null,setItem:(...a)=>writes.push(a)},setInterval:noop,clearInterval:noop,setTimeout:noop,clearTimeout:noop,console});
  const M=MH.model;M.sessions=[session];
  const image={id:assetId,kind:'image',name:'synthetic.png',mime:'image/png',sourceId,sourceRevision:revision,readonly:true,status:'available',preview:`/api/native-sessions/${sourceId}/images/${assetId}?sourceRevision=${revision}`};
  const envelope={sessionId:session.id,sourceId,sourceRevision:revision,engine:'codex',nativeSessionId:source.nativeId,project:source.project,accountConnectionId:null,
    capturedAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+299000).toISOString(),source,messages:[],preview:true,readonly:true};
  return {M,session,image,writes,calls,seed:(images,text='',role='user')=>M.seedNativeReadPreview({...envelope,messages:[{id:'synthetic-message',role,text,engine:'codex',attachments:images}]}),read:()=>M.nativeTranscript(session)};
}
test('image-only source preview survives bootstrap as a bounded descriptor without data or runtime state',()=>{
 const f=fixture(),before=JSON.stringify(f.session);assert.equal(f.seed([{...f.image,data:'PRIVATE_BYTES',path:'C:/do-not-read',tools:[{status:'running'}]}]),true);
 const state=f.read();assert.equal(state.messages[0].text,'');assert.equal(state.messages[0].attachments[0].preview,f.image.preview);assert.equal(state.preview,true);
 assert.doesNotMatch(JSON.stringify(state),/PRIVATE_BYTES|do-not-read|running/);assert.equal(JSON.stringify(f.session),before);assert.equal(f.calls.length,0);assert.equal(f.writes.length,0);
});
for(const [name,patch] of [['remote URL',{preview:'https://example.invalid/image.png'}],['file URL',{preview:'file:///C:/synthetic.png'}],['foreign source',{sourceId:'nh_'+'d'.repeat(64)}],['foreign revision',{sourceRevision:'e'.repeat(64)}],['active descriptor',{readonly:false}],['unsupported MIME',{mime:'image/svg+xml'}]])test('bootstrap rejects '+name+' without promoting text paths to images',()=>{
 const f=fixture();assert.equal(f.seed([{...f.image,...patch}],'Ordinary preserved text C:/synthetic.png'),true);assert.equal(f.read().messages[0].text,'Ordinary preserved text C:/synthetic.png');assert.equal(f.read().messages[0].attachments,undefined);assert.equal(f.calls.length,0);
});
test('unavailable native image is an explicit placeholder and cannot retain an arbitrary URL',()=>{
 const f=fixture();assert.equal(f.seed([{...f.image,status:'unavailable',errorCode:'image_missing',preview:'file:///private'}]),true);
 const a=f.read().messages[0].attachments[0];assert.equal(a.status,'unavailable');assert.equal(a.errorCode,'image_missing');assert.equal(a.preview,undefined);
});
test('assistant image descriptors cannot inject a user attachment preview',()=>{
 const f=fixture();assert.equal(f.seed([f.image],'Assistant text','agent'),true);assert.equal(f.read().messages[0].attachments,undefined);
});
test('bootstrap image list is bounded to eight descriptors',()=>{
 const f=fixture();assert.equal(f.seed(Array.from({length:20},()=>f.image)),true);assert.equal(f.read().messages[0].attachments.length,8);
});
