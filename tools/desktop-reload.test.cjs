'use strict';
// Source-bound shortcut regression only. Not real Electron/window acceptance.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{EventEmitter}=require('node:events');
const root=path.resolve(__dirname,'..'),entry=path.join(root,'desktop/main.cjs');
async function fixture(args=[]){
 const app=Object.assign(new EventEmitter(),{setPath(){},requestSingleInstanceLock:()=>true,whenReady:()=>Promise.resolve(),quit(){}}),wins=[],ipcMain=new EventEmitter();
 class BrowserWindow extends EventEmitter{
  constructor(options){super();this.options=options;this.shown=0;this.focused=0;wins.push(this);this.webContents=Object.assign(new EventEmitter(),{reload:()=>this.normal++,reloadIgnoringCache:()=>this.hard++,setWindowOpenHandler(){},send(){}});this.normal=0;this.hard=0;}
  removeMenu(){this.menuRemoved=true;}loadURL(url){this.loadedUrl=url;return Promise.resolve();}show(){this.shown++;}restore(){}focus(){this.focused++;}isMinimized(){return false;}
 }
 const native={app,BrowserWindow,ipcMain,shell:{openExternal(){}},nativeTheme:{shouldUseDarkColors:false}};
 vm.runInNewContext(fs.readFileSync(entry,'utf8'),{require:name=>name==='electron'?native:name==='node:fs'?{existsSync:()=>false}:require(name),process:{argv:['electron',entry,...args],stdout:{write(){}}},__dirname:path.dirname(entry),URL,console,setTimeout(){},clearTimeout(){}},{filename:entry});
 await Promise.resolve();await Promise.resolve();return{win:wins[0],app,ipcMain};
}
const input=(key,extra={})=>({type:'keyDown',key,code:key==='F5'?'F5':'Key'+key.toUpperCase(),control:false,shift:false,alt:false,meta:false,isAutoRepeat:false,...extra});
function press(win,key){let prevented=0;win.webContents.emit('before-input-event',{preventDefault(){prevented++;}},key);return prevented;}
test('removed-menu desktop explicitly handles Ctrl+R and F5 in its main window webContents',async()=>{
 const {win}=await fixture();assert.ok(win.menuRemoved);assert.ok(win.webContents.listenerCount('before-input-event')>0,'displayed menu kbd text is not a real shortcut handler');
 assert.equal(press(win,input('r',{control:true})),1);assert.equal(win.normal+win.hard,1);assert.equal(press(win,input('F5')),1);assert.equal(win.normal+win.hard,2);assert.equal(win.loadedUrl,'http://127.0.0.1:8809/');
});
test('hard reload is explicit and irrelevant, key-up or repeated keys never reload',async()=>{
 const {win}=await fixture();assert.equal(press(win,input('r',{control:true,shift:true})),1);assert.equal(win.hard,1);
 for(const key of [input('r'),input('r',{control:true,type:'keyUp'}),input('r',{control:true,isAutoRepeat:true}),input('r',{control:true,alt:true}),input('r',{meta:true}),input('F5',{alt:true})])assert.equal(press(win,key),0);
 assert.equal(win.normal+win.hard,1);
});
test('normal desktop is visible before first paint and reopening shows the existing window; capture mode stays hidden',async()=>{
 const {win,app}=await fixture();assert.equal(win.options.show,true,'normal user window must not depend on ready-to-show firing');
 app.emit('second-instance');assert.equal(win.shown,1);assert.equal(win.focused,1);
 const capture=await fixture(['--shot=synthetic-capture.png']);assert.equal(capture.win.options.show,false,'capture mode must remain off-screen');
});
