import {spawn} from 'child_process';const B='http://localhost:3976/';const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const s=spawn('node',['node_modules/@solid/community-server/bin/server.js','-c','@css:config/file-root.json','-f','./etagdata','-p','3976','-l','error'],{stdio:'inherit'});
try{for(let i=0;i<100;i++){try{await fetch(B);break}catch{await sleep(200)}}
const u=B+'e.md',put=(b,h={})=>fetch(u,{method:'PUT',headers:{'content-type':'text/markdown',...h},body:b});const tag=async()=>(await fetch(u,{method:'HEAD'})).headers.get('etag');
await put('one');const w=await put('one');console.log('PUT',w.status,'etag on reply:',w.headers.get('etag'));let same=0,lost=0;for(let i=0;i<10;i++){await put('mine'+i);const e=await tag();await put('theirs'+i);if(await tag()===e)same++;const r=await put('mine-again',{'if-match':e});if(r.ok)lost++}
console.log(`two saves back to back: identical etag ${same}/10, stale save wrongly accepted ${lost}/10`);
lost=0;for(let i=0;i<4;i++){await put('m'+i);const e=await tag();await sleep(1100);await put('t'+i);const r=await put('stale',{'if-match':e});if(r.ok)lost++;else if(!i)console.log('stale save answered',r.status)}console.log(`saves over a second apart: stale save wrongly accepted ${lost}/4`)}catch(e){console.log('ERR',e)}finally{s.kill();setTimeout(()=>process.exit(),200)}
