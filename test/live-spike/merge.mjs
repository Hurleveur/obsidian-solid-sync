import {spawn} from 'child_process'; import * as Y from 'yjs'; import {Server} from '@hocuspocus/server'; import {HocuspocusProvider,HocuspocusProviderWebsocket} from '@hocuspocus/provider'; import WebSocket from 'ws'; import DMP from 'diff-match-patch';
const s=new Server({port:3989,address:'127.0.0.1',quiet:true,async onAuthenticate({token,documentName}){if(token!=='member:'+documentName)throw new Error('no')}});await s.listen();
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const mk=(room,token='member:'+room)=>{const d=new Y.Doc();const w=new HocuspocusProviderWebsocket({url:'ws://127.0.0.1:3989',WebSocketPolyfill:WebSocket});const r={d,w,t:d.getText('c'),failed:false};r.p=new HocuspocusProvider({websocketProvider:w,name:room,document:d,token,onAuthenticationFailed:()=>{r.failed=true}});r.p.attach();return r};
const ok=(n,c,x='')=>console.log(c?'PASS':'FAIL',n,x);
const until=async f=>{for(let i=0;i<300;i++){if(f())return true;await sleep(10)}return false};
const sync=(...c)=>until(()=>c.every(x=>x.p.synced)&&c.every(x=>x.t.toString()===c[0].t.toString()));
// external file edit: diff last known file text against new file text, apply as edits on the live text
const three=(t,base,next)=>{const m=new DMP();const live=t.toString();const [out]=m.patch_apply(m.patch_make(base,next),live);const d=m.diff_main(live,out);let i=0;t.doc.transact(()=>{for(const[o,x]of d){if(o===0)i+=x.length;else if(o<0)t.delete(i,x.length);else{t.insert(i,x);i+=x.length}}})};
const has=(t,...w)=>w.every(x=>t.toString().includes(x));
try{
 const a=mk('n1'),b=mk('n1');await sync(a,b);a.t.insert(0,'# Plan\n\nAlpha line.\n\nBeta line.\n');await sync(a,b);
 const base=a.t.toString();
 for(let i=0;i<40;i++){a.t.insert(a.t.toString().indexOf('Alpha')+0,'a');b.t.insert(b.t.length,'b');if(i%8==0)await sleep(3)}
 await sleep(200);const conv=await sync(a,b);ok('two people typing at once converge',conv);ok('no keystroke lost',(a.t.toString().match(/a(?=a*Alpha)/g)||[]).length===40&&a.t.toString().endsWith('b'.repeat(40)));
 const lat=[];for(let i=0;i<50;i++){const L=b.t.length,t=performance.now();a.t.insert(0,'z');while(b.t.length===L)await new Promise(r=>setImmediate(r));lat.push(performance.now()-t)}lat.sort((x,y)=>x-y);console.log('keystroke to other person (same machine): median',lat[25].toFixed(2)+'ms','worst',lat[49].toFixed(2)+'ms');
 b.w.disconnect();await until(()=>b.w.status==='disconnected');console.log('b status',b.w.status);b.t.insert(b.t.length,'\nOFFLINE-B');a.t.insert(0,'ONLINE-A\n');await b.w.connect();const t0=performance.now();await until(()=>has(a.t,'OFFLINE-B')&&has(b.t,'ONLINE-A'));console.log('reconnected, status',b.w.status,(performance.now()-t0).toFixed(0)+'ms');ok('offline edit merges on reconnect',has(a.t,'OFFLINE-B','ONLINE-A'));
 three(a.t,base,base.replace('Beta line.','Beta line, edited by the assistant.'));await sleep(150);await sync(a,b);ok('outside file edit merges into live session',has(b.t,'edited by the assistant','OFFLINE-B','ONLINE-A','bbbb'));
 const x=mk('n1','stranger');await until(()=>x.failed);await sleep(200);ok('stranger refused, sees nothing',x.failed&&x.t.length===0);
 // outside edit on the very words being typed
 const c=mk('n2'),d=mk('n2');await sync(c,d);c.t.insert(0,'The meeting is on Monday.');await sync(c,d);const b2=c.t.toString();const k=d.t.toString().indexOf('Monday');d.t.delete(k,6);d.t.insert(k,'Tuesday');await sleep(100);await sync(c,d);three(c.t,b2,'The meeting is on Friday.');await sleep(100);await sync(c,d);console.log('same word changed by person (Tuesday) and file (Friday) ->',JSON.stringify(c.t.toString()));
 const e=new Y.Doc(),f=new Y.Doc();e.getText('c').insert(0,'Hello');f.getText('c').insert(0,'Hello');Y.applyUpdate(e,Y.encodeStateAsUpdate(f));console.log('both load the file themselves, then connect ->',JSON.stringify(e.getText('c').toString()));
 const seed=t=>{const x=new Y.Doc();x.clientID=1;x.getText('c').insert(0,t);return Y.encodeStateAsUpdate(x)};
 const g=new Y.Doc(),h=new Y.Doc();Y.applyUpdate(g,seed('Hello'));Y.applyUpdate(h,seed('Hello'));Y.applyUpdate(g,Y.encodeStateAsUpdate(h));ok('same seed from identical text is not doubled',g.getText('c').toString()==='Hello');
 const g2=new Y.Doc();Y.applyUpdate(g2,seed('Hello'));Y.applyUpdate(g2,seed('Well, Hello'));console.log('fixed seed but the two files differ ->',JSON.stringify(g2.getText('c').toString()));
}catch(e){console.error('FAIL',e)}finally{0;process.exit()}
