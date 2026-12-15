import worker from '../worker/src/index.ts';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';

import {writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';

import https from 'node:https';

const code = 'DUB-' + randomBytes(4).toString('hex').toUpperCase();
const rows = new Map();
const env = {ROOMS: {get:k=>rows.get(k), put:(k,v)=>rows.set(k,v)}};
let origin;
// Only the synthetic GET routes are reachable. No engine or filesystem access.
const cert=readFileSync(process.argv[2]+'.crt');
const key=readFileSync(process.argv[2]+'.key');
const server = https.createServer({cert,key},async (req,res)=>{
  if (req.method !== 'GET' || !origin) return res.writeHead(404).end();
  if (req.url === '/?room='+code) return res.end('fixture '+code);
  if (!['/join/'+code,'/rooms/'+code+'/resolve','/join/EXPIRED'].includes(req.url))
    return res.writeHead(404).end();
  const response=await worker.fetch(new Request(origin+req.url,{headers:{accept:req.headers.accept||''}}),env);
  res.writeHead(response.status,Object.fromEntries(response.headers));
  res.end(await response.text());
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
try {
  origin='https://dubmate.bkaproductions.com:'+server.address().port;
  const created=await worker.fetch(new Request(origin+'/rooms/create',{method:'POST',
    body:JSON.stringify({code,tunnel_url:origin})}),env);
  assert.equal(created.status,201);
  const get=async(path,accept='text/html')=> {
    return new Promise((resolve,reject)=>{
      https.get(origin+path,{ca:cert,family:4,lookup:(_,opts,cb)=>cb(null,'127.0.0.1',4),headers:{accept},signal:AbortSignal.timeout(8000)},res=>{
        let body='';
        res.on('data',chunk=>body+=chunk);
        res.on('end',()=>resolve(new Response(body,{status:res.statusCode,headers:res.headers})));
      }).on('error',reject);
    });
  };
  const page=await get('/join/'+code);
  assert.equal(page?.status,200);
  const html=await page.text();
  const uri=html.match(/id="open" href="([^"]+)"/)?.[1];
  assert.equal(uri,'dubmate://join/'+code);
  const path=html.match(/href="([^"]+)">Join in browser/)[1];
  assert.equal(path,'/rooms/'+code+'/resolve');
  const resolved=await (await get(path,'application/json')).json();
  assert.equal(resolved.code,code);
  assert.equal(resolved.tunnel_url,origin);
  const fallback=await get(path);
  assert.equal(fallback.status,302);
  assert.equal(fallback.headers.get('location'),origin+'/?room='+code);
  assert.equal(await (await get('/?room='+code)).text(),'fixture '+code);
  assert.equal((await get('/join/EXPIRED')).status,404);
  writeFileSync(process.argv[3],uri);
  console.log('PASS isolated HTTPS invitation, JSON, redirect, guest fixture and expired link');
} finally {
  server.close();
}
