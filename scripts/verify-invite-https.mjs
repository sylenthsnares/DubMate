import worker from '../worker/src/index.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';

const code = 'DUB-' + randomBytes(4).toString('hex').toUpperCase();
const rows = new Map();
const env = {ROOMS: {get:k=>rows.get(k), put:(k,v)=>rows.set(k,v)}};
let origin;
// Only the synthetic GET routes are reachable. No engine or filesystem access.
const server = http.createServer(async (req,res)=>{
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
const tunnel=spawn(process.argv[2],['tunnel','--no-autoupdate','--url','http://127.0.0.1:'+server.address().port],
  {windowsHide:true,stdio:['ignore','ignore','pipe']});
try {
  let log='';
  tunnel.stderr.on('data',chunk=>{log+=chunk;});
  for (let i=0;i<60&&!origin;i++) {
    await delay(500);
    origin=log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0];
  }
  assert.ok(origin,'No temporary HTTPS endpoint');
  const created=await worker.fetch(new Request(origin+'/rooms/create',{method:'POST',
    body:JSON.stringify({code,tunnel_url:origin})}),env);
  assert.equal(created.status,201);
  const get=(path,accept='text/html')=>fetch(origin+path,{headers:{accept},redirect:'manual',signal:AbortSignal.timeout(8000)});
  let page;
  for(let i=0;i<18;i++) {
    page=await get('/join/'+code).catch(()=>null);
    if(page?.ok) break;
    await delay(2000);
  }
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
  console.log('PASS public HTTPS invitation, JSON, redirect, guest fixture and expired link');
} finally {
  tunnel.kill();
  server.close();
}
