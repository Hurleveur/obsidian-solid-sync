import {spawn} from 'child_process';import fs from 'fs';import * as Y from 'yjs';import DMP from 'diff-match-patch';import WebSocket from 'ws';
import {Server} from '@hocuspocus/server';import {HocuspocusProvider,HocuspocusProviderWebsocket} from '@hocuspocus/provider';
import {createClientCredentials} from './plugin.mjs';
const B='http://localhost:3977/',N=B+'team/notes/plan.md';
const sleep=ms=>new Promise(r=>setTimeout(r,ms)),until=async(f,ms=6000)=>{const e=Date.now()+ms;while(Date.now()<e){if(await f())return true;await sleep(15)}return false};
const ok=(n,c,x='')=>console.log(c?'PASS':'FAIL',n,x);
const people=['team','alice','bob','carol','live'];
fs.writeFileSync('seed.json',JSON.stringify(people.map(p=>({email:p+'@example.com',password:'throwaway-pw',pods:[{name:p}]}))));
const css=spawn('node',['node_modules/@solid/community-server/bin/server.js','-c','@css:config/default.json','-p','3977','-l','error','--seedConfig','seed.json'],{stdio:'inherit'});
const b64=x=>Buffer.from(x).toString('base64url');
async function login(name){const c=await createClientCredentials(B.slice(0,-1),name+'@example.com','throwaway-pw');const id=c.id??c.clientId,sec=c.secret??c.clientSecret;
 const k=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);const {kty,crv,x,y}=await crypto.subtle.exportKey('jwk',k.publicKey);
 const proof=async(htu,htm)=>{const s=b64(JSON.stringify({alg:'ES256',typ:'dpop+jwt',jwk:{kty,crv,x,y}}))+'.'+b64(JSON.stringify({htu,htm,jti:crypto.randomUUID(),iat:Math.floor(Date.now()/1000)}));return s+'.'+b64(await crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},k.privateKey,Buffer.from(s)))};
 const T=B+'.oidc/token';const r=await fetch(T,{method:'POST',headers:{authorization:'Basic '+Buffer.from(encodeURIComponent(id)+':'+encodeURIComponent(sec)).toString('base64'),'content-type':'application/x-www-form-urlencoded',dpop:await proof(T,'POST')},body:'grant_type=client_credentials&scope=webid'});const token=(await r.json()).access_token;if(!token)throw Error('login '+name);
 const f=async(u,i={})=>fetch(u,{...i,headers:{...i.headers,authorization:'DPoP '+token,dpop:await proof(u,i.method??'GET')}});
 return{name,f,ticket:async()=>JSON.stringify({token,dpop:await proof(N,'HEAD')})}}
// the live server's door: hand the person's one-use proof to the pod, let the pod's own access list answer
const door=async(ticket,note)=>{const{token,dpop}=JSON.parse(ticket);const r=await fetch(note,{method:'HEAD',headers:{authorization:'DPoP '+token,dpop}});const u=/user="([^"]*)"/.exec(r.headers.get('wac-allow')??'')?.[1]??'';return{status:r.status,read:r.ok&&u.includes('read'),write:r.ok&&u.includes('write')}};
let srv;
try{
 if(!await until(async()=>{try{await fetch(B);return true}catch{return false}},25000))throw Error('no pod');
 const P={};if(!await until(async()=>{try{P.team=await login('team');return true}catch{return false}},15000))throw Error('no seed');
 for(const p of people.slice(1))P[p]=await login(p);
 await P.team.f(N,{method:'PUT',headers:{'content-type':'text/markdown'},body:'# Plan\n\nFirst line.\n\nSecond line.\n'});
 const acl=async bob=>{const w=p=>`<${B}${p}/profile/card#me>`;const rule=(n,p,m)=>`<#${n}> a acl:Authorization; acl:agent ${w(p)}; acl:accessTo <./>; acl:default <./>; acl:mode ${m}.\n`;const r=await P.team.f(B+'team/notes/.acl',{method:'PUT',headers:{'content-type':'text/turtle'},body:'@prefix acl: <http://www.w3.org/ns/auth/acl#>.\n'+rule('o','team','acl:Read,acl:Write,acl:Control')+rule('a','alice','acl:Read,acl:Write')+(bob?rule('b','bob','acl:Read'):'')+rule('l','live','acl:Read,acl:Write')});if(!r.ok)throw Error('acl '+r.status)};
 await acl(true);
 for(const[p,r,w]of[['alice',true,true],['bob',true,false],['carol',false,false]]){const d=await door(await P[p].ticket(),N);ok(`door: ${p} read=${r} write=${w}`,d.read===r&&d.write===w,JSON.stringify(d))}
 const t=await P.alice.ticket();await door(t,N);const again=await door(t,N);console.log('same ticket presented twice ->',again.status);
 const x=JSON.parse(await P.alice.ticket());const st=await fetch(N,{method:'PUT',headers:{authorization:'DPoP '+x.token,dpop:x.dpop,'content-type':'text/markdown'},body:'stolen'});ok('ticket cannot be used to write as that person',st.status===401,String(st.status));
 // live server
 let base,etag,saves=0,refused=0;const L=P.live;
 const load=async()=>{const r=await L.f(N,{headers:{'cache-control':'no-cache'}});etag=r.headers.get('etag');return r.text()};
 const merge=(doc,next)=>{const m=new DMP(),t=doc.getText('c'),live=t.toString();const[out]=m.patch_apply(m.patch_make(base,next),live);let i=0;doc.transact(()=>{for(const[o,s]of m.diff_main(live,out)){if(!o)i+=s.length;else if(o<0)t.delete(i,s.length);else{t.insert(i,s);i+=s.length}}});base=next};
 const pull=async doc=>{const n=await load();if(n!==base)merge(doc,n)};
 srv=new Server({port:3989,address:'127.0.0.1',quiet:true,debounce:300,maxDebounce:1500,
  async onAuthenticate({token,documentName,connectionConfig}){const d=await door(token,documentName);if(!d.read)throw Object.assign(new Error('refused'),{});connectionConfig.readOnly=!d.write},
  async onLoadDocument({document}){base=await load();document.getText('c').insert(0,base);const sub=await(await L.f(B+'.notifications/WebSocketChannel2023/',{method:'POST',headers:{'content-type':'application/ld+json'},body:JSON.stringify({'@context':['https://www.w3.org/ns/solid/notification/v1'],type:'http://www.w3.org/ns/solid/notifications#WebSocketChannel2023',topic:N})})).json();if(!sub.receiveFrom)throw Error(JSON.stringify(sub));const w=new WebSocket(sub.receiveFrom);w.on('message',()=>pull(document));await new Promise(r=>w.on('open',r));return document},
  async onStoreDocument({document}){for(let i=0;i<5;i++){const body=document.getText('c').toString();if(body===base)return;const r=await L.f(N,{method:'PUT',headers:{'content-type':'text/markdown','if-match':etag},body});if(r.status===412){refused++;await pull(document);continue}if(!r.ok)throw Error('save '+r.status);saves++;base=body;etag=(await L.f(N,{method:'HEAD'})).headers.get('etag');return}}});
 await srv.listen();
 const join=p=>{const d=new Y.Doc(),r={t:d.getText('c'),refused:false};const w=new HocuspocusProviderWebsocket({url:'ws://127.0.0.1:3989',WebSocketPolyfill:WebSocket});r.p=new HocuspocusProvider({websocketProvider:w,name:N,document:d,token:()=>P[p].ticket(),onAuthenticationFailed:()=>{r.refused=true}});r.p.attach();return r};
 const a=join('alice'),b=join('bob'),c=join('carol'),a2=join('team');
 await until(()=>a.t.length&&b.t.length&&a2.t.length&&c.refused);
 ok('all joined at once, note loaded once',[a,b,a2].every(z=>z.t.toString()==='# Plan\n\nFirst line.\n\nSecond line.\n'));ok('carol refused, sees nothing',c.refused&&!c.t.length);
 b.t.insert(0,'BOB-READONLY ');await sleep(300);ok('read-only member cannot change the note',!a.t.toString().includes('BOB'));
 for(let i=0;i<30;i++){a.t.insert(a.t.toString().indexOf('First')+5,'a');a2.t.insert(a2.t.length,'t');await sleep(5)}
 const pod=async()=>(await P.team.f(N)).text();
 ok('typing saved to the pod as plain Markdown',await until(async()=>(await pod()).includes('Firsta')&&(await pod()).endsWith('t'.repeat(30))),`saves=${saves}`);
 let s=performance.now();const now=await pod();await P.team.f(N,{method:'PUT',headers:{'content-type':'text/markdown'},body:now.replace('Second line.','Second line, by the assistant.')});
 ok('outside edit on the pod appears in the live session',await until(()=>a.t.toString().includes('by the assistant')),(performance.now()-s).toFixed(0)+'ms');
 // outside writer and typist collide repeatedly
 for(let i=0;i<8;i++){a.t.insert(0,`T${i} `);const cur=await pod();await P.team.f(N,{method:'PUT',headers:{'content-type':'text/markdown'},body:cur+`\nout${i}`});a2.t.insert(0,`U${i} `);await sleep(120)}
 await sleep(2500);const fin=await pod();const want=[...Array(8).keys()].flatMap(i=>[`T${i} `,`U${i} `,`out${i}`]);
 ok('collisions: every edit once, pod equals session',want.every(w=>fin.split(w).length===2)&&fin===a.t.toString()&&fin===a2.t.toString(),`refused saves=${refused} missing=${want.filter(w=>!fin.includes(w))} doubled=${want.filter(w=>fin.split(w).length>2)}`);
 await acl(false);const after=await door(await P.bob.ticket(),N);ok('bob removed from the access list: next check refuses',!after.read,String(after.status));
}catch(e){console.error('ERROR',e)}finally{css.kill();setTimeout(()=>process.exit(),300)}
