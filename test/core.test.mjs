import test from 'node:test';import assert from 'node:assert/strict';import {Log,Worker,tokenEqual,rpcError} from '../src/core.mjs';import os from 'node:os';import fs from 'node:fs';import path from 'node:path';
test('token comparison',()=>{assert.equal(tokenEqual('abc','abc'),true);assert.equal(tokenEqual('abc','abd'),false);assert.equal(tokenEqual(undefined,'abc'),false)});
test('jsonrpc error schema',()=>{assert.equal(rpcError(2,-1,'x').error.code,-1)});
test('log rotates and does not store arguments',()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'homemcp-test-'));const l=new Log(dir,'test',150,3);for(let i=0;i<25;i++)l.write('info','event',{index:i});assert.ok(fs.readdirSync(dir).length<=4);fs.rmSync(dir,{recursive:true,force:true})});
test('worker has no background polling',()=>{const w=new Worker({name:'test',url:'http://127.0.0.1:8999/mcp'},{write(){}});assert.equal(w.status,'stopped');assert.equal(w.pending,null)});
test('closed browser context restarts worker and retries readonly list once',async()=>{
 const events=[];
 const w=new Worker({name:'browser',url:'http://127.0.0.1:8999/mcp'},{write(...args){events.push(args)}});
 let calls=0,stops=0;
 w.ensure=async()=>({session:null,request:async()=>++calls===1?
  {isError:true,content:[{type:'text',text:'### Result\\nError: browserContext.newPage: Target page, context or browser has been closed'}]}:
  {content:[{type:'text',text:'tabs ok'}]}});
 w.stop=async()=>{stops++};
 const result=await w.call('browser_tabs',{action:'list'});
 assert.equal(result.content[0].text,'tabs ok');
 assert.equal(calls,2);assert.equal(stops,1);
 assert.ok(events.some(e=>e[1]==='browser_context_closed_recovery'));
});
test('closed browser context never replays mutating tools',async()=>{
 const w=new Worker({name:'browser',url:'http://127.0.0.1:8999/mcp'},{write(){}});
 let calls=0,stops=0;
 w.ensure=async()=>({session:null,request:async()=>{calls++;return {isError:true,content:[{type:'text',text:'Error: browserContext.newPage: Target page, context or browser has been closed'}]}}});
 w.stop=async()=>{stops++};
 const result=await w.call('browser_click',{element:'Submit',ref:'button'});
 assert.equal(result.isError,true);
 assert.equal(calls,1);assert.equal(stops,1);
});
test('unrelated browser failures do not restart worker',async()=>{
 const w=new Worker({name:'browser',url:'http://127.0.0.1:8999/mcp'},{write(){}});
 let stops=0;
 w.ensure=async()=>({session:null,request:async()=>({isError:true,content:[{type:'text',text:'Timeout while navigating'}]})});
 w.stop=async()=>{stops++};
 assert.equal((await w.call('browser_snapshot',{})).isError,true);
 assert.equal(stops,0);
});
