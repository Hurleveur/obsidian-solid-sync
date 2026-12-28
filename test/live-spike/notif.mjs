import {spawn} from 'child_process'; import WebSocket from 'ws';
const B='http://localhost:3988/';
const s=spawn('node',['node_modules/@solid/community-server/bin/server.js','-c','@css:config/default.json','-p','3988','-l','warn'],{stdio:'inherit'});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
try{
 let up=false;for(let i=0;i<80&&!up;i++){try{await fetch(B);up=true}catch{await sleep(250)}} if(!up)throw Error('no server');
 const put=async(p,b)=>{const r=await fetch(B+p,{method:'PUT',headers:{'content-type':'text/markdown'},body:b});if(!r.ok)throw Error(p+' '+r.status+' '+await r.text());return r};
 await put('v/top.md','x');await put('v/sub/deep.md','x');
 const log=[];
 const sub=async p=>{const r=await fetch(B+'.notifications/WebSocketChannel2023/',{method:'POST',headers:{'content-type':'application/ld+json'},body:JSON.stringify({'@context':['https://www.w3.org/ns/solid/notification/v1'],type:'http://www.w3.org/ns/solid/notifications#WebSocketChannel2023',topic:B+p})});const j=await r.json();if(!j.receiveFrom)throw Error(JSON.stringify(j));const w=new WebSocket(j.receiveFrom);w.on('message',m=>{const d=JSON.parse(m);log.push({sub:p,type:d.type,obj:String(d.object).replace(B,''),target:d.target&&String(d.target).replace(B,''),t:performance.now()})});await new Promise((a,b)=>{w.on('open',a);w.on('error',b)})};
 for(const p of['v/','v/sub/','v/sub/deep.md'])await sub(p);
 const step=async(n,f)=>{log.length=0;const t=performance.now();await f();const d=performance.now()-t;await sleep(700);console.log('\n'+n,'| request',d.toFixed(0)+'ms');if(!log.length)console.log('  (nothing)');for(const l of log)console.log('  heard on',l.sub,'|',l.type,l.obj,l.target?'in '+l.target:'','|',(l.t-t).toFixed(0)+'ms')};
 await step('edit v/top.md',()=>put('v/top.md','y'));
 await step('edit v/sub/deep.md',()=>put('v/sub/deep.md','y'));
 await step('create v/new.md',()=>put('v/new.md','y'));
 await step('create v/sub/new.md',()=>put('v/sub/new.md','y'));
 await step('delete v/sub/new.md',()=>fetch(B+'v/sub/new.md',{method:'DELETE'}));
 const n=100,t=performance.now();for(let i=0;i<n;i++)await put('v/top.md','k'.repeat(5000)+i);console.log('\n100 sequential 5 KB saves, mean',((performance.now()-t)/n).toFixed(1)+'ms');
}catch(e){console.error('FAIL',e)}finally{s.kill();setTimeout(()=>process.exit(),500)}
