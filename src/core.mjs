import {StdioMcpClient} from './stdio-mcp.mjs';
import {launchWorker,stopWorker} from './process-lifecycle.mjs';
import { spawn, execFile } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
const execFileAsync=promisify(execFile);
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export const rpcError=(id,code,message)=>({jsonrpc:'2.0',id,error:{code,message}});
export const rpcResult=(id,result)=>({jsonrpc:'2.0',id,result});
export const tokenEqual=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));
export class Log {
 constructor(dir,name='homemcp',maxBytes=10*1024*1024,maxFiles=5){this.dir=dir;this.file=path.join(dir,`${name}.log`);this.maxBytes=maxBytes;this.maxFiles=maxFiles;fs.mkdirSync(dir,{recursive:true});this.clean();}
 clean(){const prefix=path.basename(this.file);for(const f of fs.readdirSync(this.dir)){if(!f.startsWith(prefix+'.'))continue;const p=path.join(this.dir,f);try{if(Date.now()-fs.statSync(p).mtimeMs>14*86400000)fs.unlinkSync(p);}catch{}}}
 write(level,event,details={}){const line=JSON.stringify({ts:new Date().toISOString(),level,event,...details})+'\n';try{if(fs.existsSync(this.file)&&fs.statSync(this.file).size+Buffer.byteLength(line)>this.maxBytes){for(let n=this.maxFiles-1;n>=1;n--){const from=`${this.file}.${n}`,to=`${this.file}.${n+1}`;if(fs.existsSync(from)){if(n===this.maxFiles-1)fs.unlinkSync(from);else fs.renameSync(from,to);}}fs.renameSync(this.file,`${this.file}.1`);this.clean();}fs.appendFileSync(this.file,line);}catch(e){console.error('log failure',e.message)}}
}
export class McpClient {
 constructor(url,logger,timeoutMs=15000){this.url=url;this.log=logger;this.timeoutMs=timeoutMs;this.session=null;this.id=1;}
 async request(method,params,notification=false){
 const id=notification?undefined:++this.id;const body={jsonrpc:'2.0',method,...(id===undefined?{}:{id}),...(params===undefined?{}:{params})};const headers={'Content-Type':'application/json','Accept':'application/json, text/event-stream'};if(this.session)headers['Mcp-Session-Id']=this.session;
 const res=await fetch(this.url,{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(this.timeoutMs)});
 if(res.status===404&&this.session){this.session=null;throw new Error('upstream_session_lost');}
 if(!res.ok)throw new Error(`upstream_http_${res.status}`);const session=res.headers.get('mcp-session-id');if(session)this.session=session;
 if(notification)return null;
 const ct=res.headers.get('content-type')||'';
 const bodyText=await res.text();
 let out;
 if(ct.includes('text/event-stream')){
  // SSE can contain comments, keep-alives and multiple data lines. Never log payloads.
  for(const frame of bodyText.replaceAll('\r\n','\n').replaceAll('\r','\n').split('\n\n')){
   const data=frame.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
   if(!data)continue;
   let obj;try{obj=JSON.parse(data)}catch{continue}
   if(obj&&Object.hasOwn(obj,'id')&&String(obj.id)===String(id)){out=obj;break}
  }
 }else{
  try{out=JSON.parse(bodyText)}catch{throw new Error('upstream_invalid_json')}
 }
 if(!out){
  this.log.write('warn','upstream_response_unmatched',{method,status:res.status,contentType:ct.split(';')[0],bytes:Buffer.byteLength(bodyText),requestId:id});
  throw new Error(method==='tools/call'?'upstream_execution_uncertain':'upstream_missing_response');
 }
 if(out.error)throw new Error(`upstream_rpc_${out.error.code}: ${out.error.message}`);
 return out.result;
 }
 async connect(){this.session=null;const result=await this.request('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'homemcp',version:'0.1.0'}});await this.request('notifications/initialized',{},true);return result;}
}
export async function freeLocalPort(){return new Promise((resolve,reject)=>{const s=net.createServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(e=>e?reject(e):resolve(p))})});}
async function isPortOpen(url,timeout=350){const u=new URL(url);return new Promise(resolve=>{const s=net.createConnection({host:u.hostname,port:Number(u.port)});let doneFlag=false;const done=x=>{if(doneFlag)return;doneFlag=true;s.destroy();resolve(x)};s.setTimeout(timeout);s.once('connect',()=>done(true));s.once('error',()=>done(false));s.once('timeout',()=>done(false))})}
export async function ownsListener(port,rootPid){
 if(process.platform==='darwin'){
  // Verify the LISTEN socket belongs to the exact worker we spawned.
  // Never trust a foreign process merely because its port is reachable.
  if(!Number.isInteger(rootPid)||rootPid<=0)return false;
  try {
   const {stdout}=await execFileAsync('/usr/sbin/lsof',['-nP','-a','-p',String(rootPid),'-iTCP:'+port,'-sTCP:LISTEN','-t'],{timeout:3000,maxBuffer:8192});
   return stdout.trim().split(/\s+/).includes(String(rootPid));
  }catch{return false}
 }
 if(process.platform!=='win32')return true;
 if(!Number.isInteger(rootPid)||rootPid<=0)return false;
 // Fast path for a directly spawned server, avoiding PowerShell cold-start latency.
 // Still require a real LISTEN socket whose PID exactly matches our child.
 try {
  const {stdout}=await execFileAsync('netstat.exe',['-ano','-p','TCP'],{windowsHide:true,timeout:3000,maxBuffer:4*1024*1024});
  for(const line of stdout.split(/\r?\n/)){
   const parts=line.trim().split(/\s+/);
   if(parts.length<5||parts[0]!=='TCP'||parts[3]!=='LISTENING')continue;
   const addr=parts[1],pid=Number(parts[4]);
   if(pid===rootPid&&addr.endsWith(':'+port)&&addr.startsWith('127.0.0.1:'))return true;
  }
 }catch{}
 // Query the port owner once and walk its ancestors. Do not use names or command lines
 // to adopt somebody else's process.
 const ps=`$ErrorActionPreference='Stop';$portValue=${port};$rootValue=${rootPid};$listeners=@(Get-NetTCPConnection -State Listen -LocalPort $portValue -ErrorAction Stop);$listener=$listeners | Where-Object { $_.LocalAddress -eq '127.0.0.1' } | Select-Object -First 1;if($null -eq $listener){exit 3};$current=[int]$listener.OwningProcess;$seen=@{};for($n=0;$n -lt 32 -and $current -gt 0;$n++){if($current -eq $rootValue){Write-Output 'OWNED';exit 0};if($seen.ContainsKey([string]$current)){break};$seen[[string]$current]=$true;$proc=Get-CimInstance Win32_Process -Filter "ProcessId=$current" -ErrorAction Stop;if($null -eq $proc){break};$current=[int]$proc.ParentProcessId};exit 4`;
 try {const {stdout}=await execFileAsync('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,timeout:10000,maxBuffer:16384});return stdout.trim()==='OWNED';}
 catch(e){return false;}
}
function setPort(spec,port){const url=new URL(spec.url);url.port=String(port);spec.url=url.toString();const i=(spec.args||[]).findIndex(v=>v==='--port');if(i<0||i===spec.args.length-1)throw new Error('worker_missing_port_argument');spec.args[i+1]=String(port)}
export class Worker {
 constructor(spec,log,onPortChange=async()=>{}){this.spec=spec;this.log=log;this.onPortChange=onPortChange;this.child=null;this.client=null;this.pending=null;this.tools=[];this.status='stopped';this.failures=0;this.retryAfter=0;this.stopping=false;this.owned=false}
 async ensure(){if(this.spec.transport==='stdio')return this.ensureStdio();if(this.pending)return this.pending;if(this.child&&this.child.exitCode===null&&this.client&&this.status==='ready'&&this.owned)return this.client;if(Date.now()<this.retryAfter)throw new Error(`worker_${this.spec.name}_backoff`);this.pending=this._ensure().finally(()=>{this.pending=null});return this.pending}
 async ensureStdio(){
  if(this.pending)return this.pending;
  if(this.client&&this.status==='ready'&&this.client.child?.exitCode===null)return this.client;
  if(Date.now()<this.retryAfter)throw Error('stdio_worker_backoff');
  this.pending=(async()=>{
   this.status='starting';
   try{
    const client=new StdioMcpClient(this.spec,{maxLineBytes:this.spec.maxLineBytes||4*1024*1024});
    await client.connect();this.client=client;this.child=client.child;this.owned=true;
    const tools=await client.list();this.tools=tools;this.status='ready';this.failures=0;
    client.on('unavailable',()=>{this.status='stopped';this.owned=false;this.client=null;this.child=null});
    this.log.write('info','stdio_worker_ready',{worker:this.spec.name,count:tools.length});
    return client;
   }catch(e){this.status='failed';this.client=null;this.child=null;this.owned=false;this.failures++;this.retryAfter=Date.now()+1000;throw e}
  })().finally(()=>{this.pending=null});
  return this.pending;
 }
 async _ensure(){this.status='starting';try{
 if(this.child&&(this.child.exitCode!==null||this.child.signalCode!==null))this.child=null;
 if(!this.child){
 for(let i=0;i<8&&await isPortOpen(this.spec.url);i++){const previous=this.spec.url,replacement=await freeLocalPort();setPort(this.spec,replacement);await this.onPortChange(this.spec);this.log.write('warn','worker_port_rebound',{worker:this.spec.name,previousPort:new URL(previous).port,newPort:replacement})}
 if(await isPortOpen(this.spec.url))throw new Error('no_free_worker_port');
 const opts={cwd:this.spec.cwd||process.cwd(),env:{...process.env,...(this.spec.env||{})},windowsHide:true,stdio:['ignore','pipe','pipe'],shell:false};
 // Worker is launched directly. On Windows, its descendants inherit the
 // Manager-owned Job Object through the Host, while Host retains Worker ownership.
 const child=launchWorker(this.spec,opts);this.child=child;this.owned=false;
 child.stdout.on('data',d=>this.log.write('debug','worker_stdout',{worker:this.spec.name,bytes:d.length}));
 child.stderr.on('data',d=>this.log.write('warn','worker_stderr',{worker:this.spec.name,bytes:d.length}));
 child.on('error',e=>{this.log.write('error','worker_spawn_error',{worker:this.spec.name,message:e.message});this.status='stopped';this.client=null;this.owned=false});
 child.on('exit',(code,signal)=>{this.log.write('warn','worker_exit',{worker:this.spec.name,code,signal});if(this.child===child){this.child=null;this.client=null;this.owned=false;this.status='stopped'}});
 this.log.write('info','worker_spawn',{worker:this.spec.name,pid:child.pid});
 }
 const deadline=Date.now()+(this.spec.startupMs||25000);let lastError;
 while(Date.now()<deadline){if(!this.child)throw new Error('worker_exited_during_startup');try{
 if(!await isPortOpen(this.spec.url,250)){await sleep(400);continue}
 if(!await ownsListener(Number(new URL(this.spec.url).port),this.child.pid))throw new Error('listener_not_owned_by_worker');
 const client=new McpClient(this.spec.url,this.log);await client.connect();const result=await client.request('tools/list',{});this.client=client;this.tools=result.tools||[];this.owned=true;this.status='ready';this.failures=0;this.log.write('info','worker_ready',{worker:this.spec.name,count:this.tools.length});return client;
 }catch(e){lastError=e;await sleep(500)}}
 throw new Error(`mcp_not_ready: ${lastError?.message||'timeout'}`);
 }catch(e){this.status='failed';this.client=null;this.owned=false;this.failures++;this.retryAfter=Date.now()+Math.min(60000,1000*2**Math.min(this.failures,6));this.log.write('error','worker_start_failed',{worker:this.spec.name,message:e.message,backoffMs:this.retryAfter-Date.now()});await this.stop();throw e}}
 async call(name,args){
  if(this.spec.transport==='stdio')return (await this.ensure()).call(name,args);
  let c=await this.ensure();
  // Validate the upstream session before sending a potentially non-idempotent tool call.
  if(c.session){
   try{await c.request('ping',{});}
   catch(e){
    if(!e.message.includes('upstream_session_lost'))throw e;
    this.client=null;this.owned=false;this.status='stopped';
    this.log.write('warn','session_reconnect_before_call',{worker:this.spec.name});
    c=await this.ensure();
   }
  }
  try{
   const result=await c.request('tools/call',{name,arguments:args||{}});
   // Playwright --shared-browser-context caches a context even after Edge crashes.
   // Reset only the browser worker on this precise failure. Do not repeat actions
   // that may have side effects (navigation, clicks, typing, etc.).
   const closed=this.spec.name==='browser'&&result?.isError===true&&
    result.content?.some(part=>part.type==='text'&&
      /browserContext\.newPage: Target page, context or browser has been closed/.test(part.text||''));
   if(!closed)return result;
   this.log.write('warn','browser_context_closed_recovery',{worker:'browser'});
   await this.stop();
   const safeRetry=(name==='browser_snapshot')||(name==='browser_tabs'&&args?.action==='list');
   if(!safeRetry)return result;
   this.log.write('info','browser_readonly_retry',{tool:name});
   const fresh=await this.ensure();
   return await fresh.request('tools/call',{name,arguments:args||{}});
  }catch(e){if(e.message.includes('upstream_session_lost')){this.client=null;this.owned=false;this.status='stopped';this.log.write('warn','session_lost',{worker:this.spec.name})}throw e}
 }
 async list(){if(this.spec.transport==='stdio')return (await this.ensure()).list();const c=await this.ensure();const result=await c.request('tools/list',{});this.tools=result.tools||[];return this.tools}
 async stop(){if(this.spec.transport==='stdio'){const client=this.client;this.client=null;this.child=null;this.owned=false;this.status='stopped';await client?.stop();return;}this.client=null;this.owned=false;const child=this.child;if(!child){this.status='stopped';return}this.stopping=true;this.status='stopping';
 await stopWorker(child)
 if(this.child===child)this.child=null;this.stopping=false;this.status='stopped'}
}
