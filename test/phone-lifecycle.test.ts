import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { request } from 'node:http';
import { PhoneAccess } from '../electron/phone';

const url='https://retrace-phone.test.ts.net';
function fixture(){
 const root=mkdtempSync(path.join(tmpdir(),'retrace-phone-lifecycle-')),assets=path.join(root,'assets'),gateway=path.join(root,'gateway.exe');
 mkdirSync(assets);writeFileSync(path.join(assets,'phone-assets.json'),'[]');writeFileSync(gateway,'test executable marker; never executed');
 const children:ChildProcess[]=[],dir=path.join(root,'phone-private');let launches=0;
 const launch=((_file:string,args:string[])=>{
  launches++;assert.equal(args[0],'--state');assert.equal(args[1],dir);
  const child=new EventEmitter() as ChildProcess;Object.assign(child,{stdin:new PassThrough()});
  child.stdin!.once('finish',()=>queueMicrotask(()=>{child.emit('exit',0);child.emit('close',0)}));
  writeFileSync(path.join(dir,'status.json'),JSON.stringify({ready:true,url}));children.push(child);return child;
 }) as typeof spawn;
 const create=()=>new PhoneAccess(root,assets,gateway,async c=>{assert.equal(c.type,'phone.journal');return{session:null}},launch);
 return{root,dir,children,create,launches:()=>launches,dispose:()=>rmSync(root,{recursive:true,force:true}),write:(name:string,value:unknown)=>{mkdirSync(dir,{recursive:true});writeFileSync(path.join(dir,name),JSON.stringify(value))}};
}
test('phone enabled on desktop survives graceful close and reconnects on a normal new app instance; explicit off survives too',async()=>{
 const f=fixture();let phone=f.create();
 try{
  assert.equal((await phone.restore()).running,false);assert.equal(f.launches(),0);
  assert.equal((await phone.enable()).state,'ready');assert.equal(f.launches(),1);
  const config=JSON.parse(readFileSync(path.join(f.dir,'bridge.json'),'utf8'));
  const result=await new Promise<number>((resolve,reject)=>{request(config.upstream+'/api/journal',{headers:{Host:new URL(url).host,'X-Retrace-Bridge':config.secret}},r=>{r.resume();r.on('end',()=>resolve(r.statusCode!))}).on('error',reject).end()});assert.equal(result,200);
  await phone.stop();assert.equal(phone.status().state,'off');assert.equal(phone.status().enabled,true);assert.equal(JSON.parse(readFileSync(path.join(f.dir,'status.json'),'utf8')).ready,false);
  phone=f.create();assert.equal((await phone.restore()).state,'ready');assert.equal(f.launches(),2);
  await phone.disable();assert.equal(phone.status().enabled,false);assert.equal(phone.status().running,false);
  phone=f.create();assert.equal((await phone.restore()).running,false);assert.equal(f.launches(),2);
 }finally{await phone.stop();f.dispose()}
});
test('existing approved 0.7.0 phone enrollment migrates once; a stale ready file alone cannot enroll or enable access',async()=>{
 const f=fixture();let phone=f.create();
 try{
  f.write('status.json',{ready:true,url});assert.equal((await phone.restore()).running,false);assert.equal(f.launches(),0);
  mkdirSync(path.join(f.dir,'tailnet'));writeFileSync(path.join(f.dir,'tailnet','tailscaled.state'),'test approved-state marker');
  assert.equal((await phone.restore()).state,'ready');assert.equal(phone.status().enabled,true);assert.ok(existsSync(path.join(f.dir,'access.json')));
  await phone.stop();phone=f.create();assert.equal((await phone.restore()).state,'ready');assert.equal(f.launches(),2);
 }finally{await phone.stop();f.dispose()}
});
test('an explicit or corrupt off preference is never overridden by old ready health or enrolled state',async()=>{
 const f=fixture();const phone=f.create();
 try{
  f.write('status.json',{ready:true,url});mkdirSync(path.join(f.dir,'tailnet'));writeFileSync(path.join(f.dir,'tailnet','tailscaled.state'),'test');
  for(const value of [{version:1,enabled:false},{version:1,enabled:'true'},{enabled:true},null]){f.write('access.json',value);assert.equal((await phone.restore()).running,false)}
  writeFileSync(path.join(f.dir,'access.json'),'invalid json');assert.equal((await phone.restore()).running,false);assert.equal(f.launches(),0);
 }finally{await phone.stop();f.dispose()}
});
test('concurrent enable commands create one gateway; disabling remains final and unexpected exit clears stale ready health',async()=>{
 const f=fixture();const phone=f.create();
 try{
  await Promise.all([phone.enable(),phone.enable()]);assert.equal(f.launches(),1);
  const child=f.children[0];child.emit('exit',1);child.emit('close',1);await new Promise(r=>setTimeout(r,10));assert.equal(phone.status().running,false);assert.equal(JSON.parse(readFileSync(path.join(f.dir,'status.json'),'utf8')).ready,false);
  await Promise.all([phone.enable(),phone.disable()]);assert.equal(phone.status().running,false);assert.equal(phone.status().enabled,false);assert.equal(f.launches(),2);
 }finally{await phone.stop();f.dispose()}
});
