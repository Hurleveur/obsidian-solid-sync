import {spawn} from 'child_process';import fs from 'fs';import WebSocket from 'ws';import {Server} from '@hocuspocus/server';
const sleep=ms=>new Promise(r=>setTimeout(r,ms)),until=async(f,ms=25000)=>{const e=Date.now()+ms;while(Date.now()<e){try{const v=await f();if(v)return v}catch{}await sleep(100)}return false};
const ok=(n,c,x='')=>console.log(c?'PASS':'FAIL',n,x);const root=process.cwd()+'/obs';fs.rmSync(root,{recursive:true,force:true});const kids=[];
const SEED='# Plan\n\nFirst line.\n\nSecond line.\n';
const srv=new Server({port:3989,address:'127.0.0.1',quiet:true,async onLoadDocument({document}){document.getText('c').insert(0,SEED);return document}});await srv.listen();
async function boot(n,port){const h=`${root}/${n}`,v=h+'/vault',pd=v+'/.obsidian/plugins/spike';for(const x of[pd,h+'/data',h+'/run'])fs.mkdirSync(x,{recursive:true,mode:0o700});
 fs.writeFileSync(v+'/plan.md',SEED);fs.copyFileSync('obs-main.js',pd+'/main.js');fs.writeFileSync(pd+'/manifest.json',JSON.stringify({id:'spike',name:'spike',version:'0.0.1',minAppVersion:'1.0.0',description:'x',author:'x',isDesktopOnly:false}));fs.writeFileSync(v+'/.obsidian/community-plugins.json','["spike"]');
 fs.writeFileSync(h+'/data/obsidian.json',JSON.stringify({vaults:{abc123:{path:v,ts:1,open:true}},updateDisabled:true}));
 const env={...process.env,HOME:h,XDG_CONFIG_HOME:h+'/cfg',XDG_RUNTIME_DIR:h+'/run',DBUS_SESSION_BUS_ADDRESS:'disabled:'};delete env.WAYLAND_DISPLAY;
 const k=spawn('/opt/obsidian/obsidian',['--no-sandbox','--disable-gpu','--ozone-platform=x11',`--user-data-dir=${h}/data`,`--remote-debugging-port=${port}`],{env,stdio:'ignore',detached:true});kids.push(k);
 const pg=await until(async()=>(await(await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t=>t.type==='page'&&t.url.includes('index.html')));if(!pg)throw Error('no window '+n);
 const ws=new WebSocket(pg.webSocketDebuggerUrl);await new Promise(r=>ws.on('open',r));let id=0;const w={};ws.on('message',m=>{const j=JSON.parse(m);w[j.id]?.(j);delete w[j.id]});
 const send=(method,params={})=>new Promise(r=>{w[++id]=r;ws.send(JSON.stringify({id,method,params}))});
 const ev=async e=>{const r=await send('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true});if(r.result?.exceptionDetails)throw Error(r.result.exceptionDetails.exception?.description);return r.result?.result?.value};
 if(!await until(()=>ev('!!(window.app&&app.workspace&&app.workspace.layoutReady)')))throw Error('not ready '+n);
 await ev(`(async()=>{await app.plugins.setEnable(true);if(!app.plugins.plugins.spike)await app.plugins.enablePlugin('spike');document.querySelectorAll('.modal-close-button').forEach(x=>x.click())})()`);
 return{ev,send,file:()=>fs.readFileSync(v+'/plan.md','utf8'),ver:await ev('navigator.userAgent.match(/obsidian\\/\\S+/)?.[0]'),type:async s=>{for(const c of s){await send('Input.insertText',{text:c});await sleep(4)}},shot:async f=>fs.writeFileSync(f,Buffer.from((await send('Page.captureScreenshot')).result.data,'base64'))}}
try{
 const [a,b]=await Promise.all([boot('a',9401),boot('b',9402)]);console.log(a.ver);
 await a.ev("spike.start('Ana','#d9480f')");await b.ev("spike.start('Ben','#1971c2')");
 const cur=(x,s)=>x.ev(`(()=>{const v=spike.view,p=v.state.doc.toString().indexOf(${JSON.stringify(s)})+${s.length};v.dispatch({selection:{anchor:p}});v.focus()})()`);
 const doc=x=>x.ev('spike.view.state.doc.toString()');
 await cur(a,'First line.');await cur(b,'Second line.');
 await Promise.all([a.type(' Ana types this while Ben types too.'),b.type(' Ben types this at the same moment.')]);
 const good=await until(async()=>{const x=await doc(a);return x===await doc(b)&&x.includes('First line. Ana types this while Ben types too.')&&x.includes('Second line. Ben types this at the same moment.')},5000);ok('two real Obsidian windows typing at once agree, nothing lost',good);
 ok("each sees the other's cursor",await a.ev("!!document.querySelector('.cm-ySelectionCaret')")&&await b.ev("!!document.querySelector('.cm-ySelectionCaret')"));
 ok('both vault files saved, plain Markdown, identical',await until(async()=>a.file()===b.file()&&a.file()===await doc(a),8000));
 const lat=[];for(let i=0;i<20;i++){const L=await b.ev('spike.view.state.doc.length');const t=performance.now();await a.type('.');while(await b.ev('spike.view.state.doc.length')===L);lat.push(performance.now()-t)}lat.sort((x,y)=>x-y);console.log('key to other window, median',lat[10].toFixed(0)+'ms (includes test overhead)');
 await a.shot('ana.png');
 // a program changes the note file inside Ana's vault, as Pronis or Syncthing would
 const f=`${root}/a/vault/plan.md`;fs.writeFileSync(f,a.file().replace('# Plan','# Plan by the assistant'));
 ok('file changed on disk in one vault reaches both windows',await until(async()=>(await doc(b)).includes('by the assistant')&&(await doc(a))===(await doc(b)),6000));
 const fin=await doc(b);ok('...and doubles or drops nothing',fin.split('First line.').length===2&&fin.split('Second line.').length===2,JSON.stringify(fin.slice(0,60)));
}catch(e){console.log('ERROR',e.message)}finally{for(const k of kids)try{process.kill(-k.pid,'SIGKILL')}catch{}setTimeout(()=>process.exit(),300)}
