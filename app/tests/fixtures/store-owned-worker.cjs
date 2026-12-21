"use strict";
// Self-owned fixture: only the supplied random temp data directory and loopback.
const http=require("node:http");
const {createStore}=require("../../lib/store");
let store,server,closing=false;
function send(value){if(process.connected)process.send(value);}
async function close(discard=false){if(closing)return;closing=true;if(discard)store?.discardPendingWrites?.();if(server){server.closeAllConnections();if(server.listening)await new Promise(r=>server.close(r));}store?.close?.();}
(async()=>{
 try{
  store=createStore(process.argv[2],{deferWrites:true});
  server=http.createServer((req,res)=>{res.setHeader("content-type","application/json");res.end(JSON.stringify({theme:store.state.settings.theme,sessions:Object.keys(store.state.sessions)}));});
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(Number(process.argv[3]||0),"127.0.0.1",resolve);});
  store.activate?.();
  send({type:"ready",port:server.address().port});
 }catch(error){send({type:"failed",code:error.code||"START_FAILED"});await close(true);process.exitCode=1;if(process.connected)process.disconnect();}
})();
process.on("message",async message=>{try{
 if(message.op==="save"){if(message.marker)store.state.sessions[message.marker]={id:message.marker,messages:[]};if(message.theme)store.state.settings.theme=message.theme;store.save();send({type:"saved"});}
 else if(message.op==="close"){await close();send({type:"closed"});if(process.connected)process.disconnect();}
}catch(error){send({type:"operation-failed",code:error.code||"UNKNOWN"});}});
