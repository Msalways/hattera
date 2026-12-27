import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { CollaborationService } from "./collaboration-service.ts";
import { CollaborationExecution, executionReadiness, type ExecutionRuntime } from "./collaboration-execution.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { PrivateNetworkBusyError } from "./private-network.ts";
import type { PrivateNetworkState } from "../shared/private-network.ts";
import type { ExecutionJob } from "../shared/collaboration-execution.ts";
import { executionCommand } from "../shared/collaboration-execution.ts";

const cleanup: Array<()=>Promise<void>>=[];
/** Every computer of a test, so time can pass on all of them. */
const computers=new Map<string,()=>CollaborationExecution>();
afterEach(async()=>{vi.useRealTimers();await Promise.all(cleanup.splice(0).map(close=>close()));});
type Account='ready'|'needs-setup'|'checking';
async function fixture() {
  const peers=new Map<string,CollaborationService>();
  const create=(name:string,index:number)=>{
    const directory=mkdtempSync(join(tmpdir(),'hattera-execution-test-'));
    const address=`http://100.65.2.${index}`;
    let fingerprint='original', lost=false, dropped=0, busy=0, online=true, reachesTailscale=true, statusFails=0, hang=false, ready=true, submitGate:Promise<void>|undefined, replyGate:(()=>Promise<void>)|undefined, stopsAtOnce=true, everyAccount:Account='ready', slots=Infinity, prepareFails=0, stopGates:Array<Promise<void>>=[], checkGate:Promise<void>|undefined, admissionGate:Promise<void>|undefined;
    const sent:string[]=[],accounts=new Map<string,Account>();let underway=0,checks=0;
    const calls: Array<ExecutionJob & { threadId?: string; botId?: string }>=[], stops:string[]=[];
    const tasks=new Map<string,{busy:boolean;succeeded:boolean;result:string}>();
    const network={async status():Promise<PrivateNetworkState>{if(statusFails>0){statusFails--;throw new Error('no answer');}return {online:reachesTailscale,available:true,enabled:online,state:online?'connected':'disconnected',origin:address,authorizationUrl:null,message:null,peers:[],peerTransport:true};},
      async peer(endpoint:string,body:unknown){
        if(!online)throw new Error('offline');
        if(busy>0){busy--;throw new PrivateNetworkBusyError();}
        if(dropped>0){dropped--;throw new Error('lost request');}
        const peer=peers.get(endpoint);if(!peer)throw new Error('missing peer');
        try{const result=await peer.handlePeer(body);const gate=replyGate;replyGate=undefined;await gate?.();if(lost){lost=false;throw new Error('lost receipt');}return {status:200,body:result};}catch{return {status:403,body:{error:'refused'}};}
      }};
    let maintained=false,forbidden=false;const service=new CollaborationService({dataDir:directory,network,allowed:()=>maintained?'Maintenance is in progress.':forbidden?'Forbidden by policy.':null,suspended:()=>maintained});peers.set(address,service);
    const call=service.callExecution.bind(service);service.callExecution=async(groupId,owner,command)=>{
      if(command.op!=='catalog')sent.push(command.op);
      underway++;
      try{if(command.op==='submit')await submitGate;return await call(groupId,owner,command);}finally{underway--;}
    };
    /** Every exchange has ended, and what it said has been written down. */
    const idle=async()=>{await until(()=>expect(underway).toBe(0));await new Promise(resolve=>setTimeout(resolve,0));};
    const runtime:ExecutionRuntime={
      fingerprint:()=>fingerprint,
      describe:async(botId,cached)=>{if(!cached)checks++;const account=accounts.get(botId)??everyAccount;await(cached?admissionGate:checkGate);return {botName:`${name} bot`,account:`${name} account`,driver:index===1?'claudeAgent':'codex',model:'native-model',effort:'high',...executionReadiness({state:account==='ready'&&(cached||ready)?'available':'unavailable',...(account==='checking'?{unconfirmed:'no-answer' as const}:{})},true),fingerprint};},
      prepare:()=>{if(prepareFails>0){prepareFails--;throw new Error('store failed');}return {threadId:randomUUID(),roomThreadId:randomUUID()};},
      start:async job=>{slots--;calls.push(job);tasks.set(job.threadId!,{busy:hang,succeeded:!hang,result:`From ${name}`});},
      inspect:job=>({...tasks.get(job.threadId!)??{busy:false,succeeded:false,result:''},waiting:false,usage:{input:10,output:5,tokensReported:true,costUsd:null}}),
      stop:async job=>{stops.push(job.id);await stopGates.shift();const task=tasks.get(job.threadId!);if(task&&stopsAtOnce)task.busy=false;},
      publish:()=>{},capacity:()=>slots>0,
    };
    let execution=new CollaborationExecution({dataDir:directory,service,runtime});computers.set(directory,()=>execution);
    cleanup.push(async()=>{computers.delete(directory);execution.close();service.close();await removeTempDir(directory);});
    return {name,service,get execution(){return execution;},get checks(){return checks;},directory,calls,stops,tasks,sent,idle,
      changeConfig(){fingerprint='changed';},loseReply(){lost=true;},busyFor(count:number){busy=count;},hang(){hang=true;},offline(){online=false;},online(){online=true;},maintenance(on:boolean){maintained=on;},forbid(){forbidden=true;},losesTailscale(){reachesTailscale=false;},findsTailscale(){reachesTailscale=true;},statusFails(count:number){statusFails=count;},loseRequests(count:number){dropped=count;},account(value:Account,botId?:string){if(botId)accounts.set(botId,value);else everyAccount=value;},slots(count:number){slots=count;},prepareFails(count:number){prepareFails=count;},stopWith(...gates:Array<Promise<void>>){stopGates=gates;},
      holdNextReply(){let release!:()=>void,arrived!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),held=new Promise<void>(resolve=>{arrived=resolve;});replyGate=()=>{arrived();return gate;};return {release,held};},stopsLater(){stopsAtOnce=false;},
      holdSubmits(){let release!:()=>void;submitGate=new Promise<void>(resolve=>{release=()=>{submitGate=undefined;resolve();};});return release;},
      holdAdmission(){let release!:()=>void;admissionGate=new Promise<void>(resolve=>{release=()=>{admissionGate=undefined;resolve();};});return release;},unavailable(){ready=false;},
      holdDispatchCheck(){let release!:()=>void;checkGate=new Promise<void>(resolve=>{release=resolve;});return release;},
      restart(){execution.close();execution=new CollaborationExecution({dataDir:directory,service,runtime});}};
  };
  const a=create('Alice',1),b=create('Bob',2),c=create('Chris',3);
  const group=await a.service.share('alice-room','Feature','Alice');
  for(const peer of [b,c]){await peer.service.join(await a.service.invite(group),'room',peer.name);await peer.service.synchronize(group);}
  await b.service.synchronize(group,group);
  const alice=a.service.localMember(group).publicKey,bob=b.service.localMember(group).publicKey,chris=c.service.localMember(group).publicKey;
  return {a,b,c,group,alice,bob,chris,create};
}
async function settle(execution:CollaborationExecution){await execution.reconcile();await Promise.resolve();await execution.reconcile();}

it('lists every other member from the first status, before anyone has answered',async()=>{
  const {b,group,alice,chris}=await fixture();
  const first=await b.execution.status(group);
  expect(first.peers.map(peer=>[peer.publicKey,peer.name,peer.targets])).toEqual([[alice,'Alice',[]],[chris,'Chris',[]]]);
  await vi.waitFor(async()=>expect((await b.execution.status(group)).peers.map(peer=>[peer.publicKey,peer.state])).toEqual([[alice,'reachable'],[chris,'reachable']]),{timeout:10000,interval:50});
});

it('lists a member once who joined again after the first reply was lost',async()=>{
  const {a,group,create}=await fixture(),dana=create('Dana',4);
  dana.loseReply();
  await dana.service.join(await a.service.invite(group),'room','Dana');await dana.service.synchronize(group).catch(()=>{});
  await dana.service.join(await a.service.invite(group),'room','Dana');await dana.service.synchronize(group);
  expect(a.service.ledger(group).members().filter(member=>member.active&&member.name==='Dana')).toHaveLength(2);
  expect((await a.execution.status(group)).peers.map(peer=>peer.name)).toEqual(['Bob','Chris','Dana']);
});

it('never dispatches a request cancelled while its fresh account check was pending',async()=>{
  const {b,group,alice}=await fixture();
  const target=await b.execution.grant({groupId:group,botId:'bot',label:'Owner account',members:[alice],approval:true});
  const id=randomUUID();await b.execution.receive(group,b.service.member(group,alice),{op:'submit',id,targetId:target,text:'Cancel during the slow check'});
  await b.execution.decide(group,id,true);
  const release=b.holdDispatchCheck(),checking=b.execution.reconcile();
  await Promise.resolve();await b.execution.cancel(group,id,true);release();await checking;await settle(b.execution);
  const reply=await b.execution.receive(group,b.service.member(group,alice),{op:'read',id});
  expect(reply.kind==='job'&&reply.job.state).toBe('cancelled');expect(b.calls).toHaveLength(0);
},20000);

it('rechecks actual account readiness before native dispatch even when admission had a cached ready snapshot',async()=>{
  const {a,b,group,alice}=await fixture();
  const target=await b.execution.grant({groupId:group,botId:'bot',label:'Owner account',members:[alice],approval:true});
  b.unavailable();
  const id=randomUUID();
  const reply=await b.execution.receive(group,b.service.member(group,alice),{op:'submit',id,targetId:target,text:'Do not execute with an unavailable account'});
  expect(reply.kind==='job'&&reply.job.state).toBe('pending-approval');
  await b.execution.decide(group,id,true);await settle(b.execution);
  const current=await b.execution.receive(group,b.service.member(group,alice),{op:'read',id});
  expect(current.kind==='job'&&current.job).toMatchObject({state:'queued',error:expect.stringContaining('must finish provider setup')});
  expect(a.calls).toHaveLength(0);expect(b.calls).toHaveLength(0);
},20000);

it('requires an owner grant and approval, routes both ways, and never executes on the requesting machine',async()=>{
  const {a,b,c,group,alice,bob}=await fixture();
  await expect(a.service.callExecution(group,bob,{op:'submit',id:randomUUID(),targetId:randomUUID(),text:'No grant'})).rejects.toThrow(/could not accept/);
  const target=await b.execution.grant({groupId:group,botId:'same-local-id',label:'Bob Codex',members:[alice],approval:true});
  const id=randomUUID();
  const admitted=await a.service.callExecution(group,bob,{op:'submit',id,targetId:target,text:'Build this feature'});
  expect(admitted.kind==='job'&&admitted.job.state).toBe('pending-approval');
  await settle(b.execution);expect(b.calls).toHaveLength(0);
  await b.execution.decide(group,id,true);await settle(b.execution);
  expect(b.calls).toHaveLength(1);expect(a.calls).toHaveLength(0);expect(c.calls).toHaveLength(0);
  const result=await a.service.callExecution(group,bob,{op:'read',id});
  expect(result.kind==='job'&&result.job).toMatchObject({state:'succeeded',owner:'Bob',requester:'Alice',result:'From Bob',usage:{input:10,output:5}});
  const reverse=await a.execution.grant({groupId:group,botId:'same-local-id',label:'Alice Claude',members:[bob],approval:false});
  await b.service.callExecution(group,alice,{op:'submit',id:randomUUID(),targetId:reverse,text:'Run on Alice'});await settle(a.execution);
  expect(a.calls).toHaveLength(1);expect(b.calls).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain('fingerprint');expect(JSON.stringify(result)).not.toContain('threadId');
},20000);

it('isolates people, groups and request IDs, and deduplicates after a lost response and restart',async()=>{
  const {a,b,c,group,alice,bob}=await fixture();
  const target=await b.execution.grant({groupId:group,botId:'bot',label:'Work account',members:[alice],approval:false});
  const id=randomUUID(),submit={op:'submit' as const,id,targetId:target,text:'Exactly once'};
  a.loseReply();await expect(a.service.callExecution(group,bob,submit)).rejects.toThrow();
  await a.service.callExecution(group,bob,submit);await settle(b.execution);expect(b.calls).toHaveLength(1);
  b.restart();await a.service.callExecution(group,bob,submit);await settle(b.execution);expect(b.calls).toHaveLength(1);
  await expect(c.service.callExecution(group,bob,{op:'read',id})).rejects.toThrow();
  await expect(c.service.callExecution(group,bob,{op:'submit',id:randomUUID(),targetId:target,text:'Not authorized'})).rejects.toThrow();
  await expect(a.service.callExecution(group,bob,{...submit,text:'Different prompt'})).rejects.toThrow();
  expect(readFileSync(join(b.directory,'collaboration/execution.json'),'utf8')).not.toContain('privateKey');
},20000);

it('revalidates configuration and membership, cancels revoked running work, and leaves independent people intact',async()=>{
  const {a,b,c,group,alice,bob,chris}=await fixture();
  const target=await b.execution.grant({groupId:group,botId:'bot',label:'Codex',members:[alice,chris],approval:true});
  const id=randomUUID();await a.service.callExecution(group,bob,{op:'submit',id,targetId:target,text:'Pending'});
  b.changeConfig();await expect(b.execution.decide(group,id,true)).rejects.toThrow(/configuration/);expect(b.calls).toHaveLength(0);
  const runningId=randomUUID();await c.service.callExecution(group,bob,{op:'submit',id:runningId,targetId:target,text:'Run until stopped'});
  b.hang();await b.execution.decide(group,runningId,true);await b.execution.reconcile();await Promise.resolve();
  b.execution.revoke(group,target);await b.execution.reconcile();
  expect(b.stops).toContain(runningId);
  expect(b.service.member(group,alice).active).toBe(true);expect(b.service.member(group,chris).active).toBe(true);
  expect(()=>b.execution.assertThread(b.calls[0]!.threadId!)).toThrow();
},20000);

it('marks a running job uncertain after restart instead of replaying it',async()=>{
  const {a,b,group,alice,bob}=await fixture();b.hang();
  const target=await b.execution.grant({groupId:group,botId:'bot',label:'Work',members:[alice],approval:false});
  const id=randomUUID();await a.service.callExecution(group,bob,{op:'submit',id,targetId:target,text:'May have side effects'});
  await b.execution.reconcile();await Promise.resolve();b.restart();await b.execution.reconcile();
  const reply=await a.service.callExecution(group,bob,{op:'read',id});
  expect(reply.kind==='job'&&reply.job.state).toBe('uncertain');expect(b.calls).toHaveLength(1);
},20000);

it('admits concurrent copies once and keeps interrupted sender delivery retryable after restart',async()=>{
  const {a,b,group,alice}=await fixture();
  const target=await b.execution.grant({groupId:group,botId:'bot',label:'Work',members:[alice],approval:false});
  const command={op:'submit' as const,id:randomUUID(),targetId:target,text:'Only one native dispatch'};
  const member=b.service.member(group,alice);
  const replies=await Promise.all([b.execution.receive(group,member,command),b.execution.receive(group,member,command)]);
  expect(replies[0]).toEqual(replies[1]);
  await settle(b.execution);expect(b.calls).toHaveLength(1);
  const job=replies[0].kind==='job'?replies[0].job:null;expect(job).not.toBeNull();
  writeFileSync(join(a.directory,'collaboration/execution.json'),JSON.stringify({version:1,grants:[],incoming:[],outgoing:[{...job,state:'sending'}]}));
  a.restart();
  expect((await a.execution.status(group)).outgoing[0]?.state).toBe('delivery-unknown');
},20000);

it('refuses local attachment authority and extra dispatch options at the peer boundary',()=>{
  expect(executionCommand.safeParse({op:'submit',id:randomUUID(),targetId:randomUUID(),text:'<attached-file path="C:/private/key" />'}).success).toBe(false);
  expect(executionCommand.safeParse({op:'submit',id:randomUUID(),targetId:randomUUID(),text:'hello',cwd:'C:/private',fullAuto:true}).success).toBe(false);
});

// Time stands still between steps, so each test decides when the next try is due.
const holdClock=()=>vi.useFakeTimers({toFake:['setInterval','clearInterval','Date']});
/** The clock moves and nothing ran meanwhile: sleep, or a clock set anew. */
const jump=(ms:number)=>vi.setSystemTime(Date.now()+ms);
/** Time passes on computers that are awake. */
async function later(ms:number){
  for(let left=ms;left>0;left-=10_000){jump(Math.min(left,10_000));await Promise.all([...computers.values()].map(execution=>execution().watch()));}
}
async function until(check:()=>void){
  const deadline=performance.now()+5000;
  for(;;){try{return check();}catch(error){if(performance.now()>deadline)throw error;}await new Promise(resolve=>setTimeout(resolve,10));}
}
type Peer=Awaited<ReturnType<typeof fixture>>['a'];
async function shared(approval=false){
  holdClock();const all=await fixture(),{a,b,group,alice,bob}=all;
  const targetId=await b.execution.grant({groupId:group,botId:'bot',label:'Work',members:[alice],approval});
  // The whole list is read before a test breaks an exchange on purpose.
  for(const deadline=performance.now()+5000;performance.now()<deadline;await new Promise(resolve=>setTimeout(resolve,10)))
    if((await a.execution.status(group)).peers.every(peer=>peer.state==='reachable'))break;
  expect((await a.execution.status(group)).peers.find(peer=>peer.publicKey===bob)?.targets).toHaveLength(1);await a.idle();
  const input={groupId:group,ownerKey:bob,targetId,text:'Do this once',id:randomUUID()};
  const saved=(peer:Peer,box:'incoming'|'outgoing')=>JSON.parse(readFileSync(join(peer.directory,'collaboration/execution.json'),'utf8'))[box].find((job:ExecutionJob)=>job.id===input.id) as ExecutionJob|undefined;
  const sender=()=>saved(a,'outgoing'),owner=()=>saved(b,'incoming');
  /** One background round of the sender, after its wait between tries. It has
   * ended when this returns, unless its answer is `held`. */
  const round=async(held=false)=>{
    await a.idle();await later(61_000);const before=a.sent.length,deadline=performance.now()+5000;
    // A tick passes over a request whose last exchange has not ended yet.
    while(a.sent.length===before&&performance.now()<deadline){await a.execution.reconcile();await new Promise(resolve=>setTimeout(resolve,10));}
    expect(a.sent).toHaveLength(before+1);if(!held)await a.idle();
  };
  const finish=async()=>{await a.idle();await settle(b.execution);await until(()=>expect(owner()?.state).toBe('succeeded'));await round();await until(()=>expect(sender()?.state).toBe('succeeded'));};
  return {...all,targetId,input,sender,owner,round,finish};
}

it('delivers a request that never arrived without a person, and runs it once',async()=>{
  const {a,b,input,sender,owner,round,finish}=await shared();
  a.loseRequests(2);
  expect((await a.execution.request(input)).state).toBe('delivery-unknown');
  await round();expect(sender()?.state).toBe('delivery-unknown');expect(owner()).toBeUndefined();
  await round();await until(()=>expect(sender()?.state).toBe('queued'));
  expect(sender()?.error).toBeUndefined();
  await finish();expect(b.calls.map(job=>job.id)).toEqual([input.id]);
},20000);

it('learns of a request whose answer was lost without a person, and runs it once',async()=>{
  const {a,b,input,sender,owner,round,finish}=await shared();
  a.loseReply();
  expect((await a.execution.request(input)).state).toBe('delivery-unknown');expect(owner()?.state).toBe('queued');
  await round();await until(()=>expect(sender()?.state).toBe('queued'));
  await finish();expect(b.calls).toHaveLength(1);
},20000);

it('waits between tries while the owner cannot be reached',async()=>{
  const {a,input}=await shared();a.loseRequests(100);
  await a.execution.request(input);expect(a.sent).toEqual(['submit']);
  await a.execution.reconcile();await new Promise(resolve=>setTimeout(resolve,50));expect(a.sent).toEqual(['submit']);
  await later(2_100);await a.execution.reconcile();await until(()=>expect(a.sent).toEqual(['submit','submit']));
  await a.idle();
  await later(2_100);await a.execution.reconcile();await new Promise(resolve=>setTimeout(resolve,50));expect(a.sent).toHaveLength(2);
},20000);

it('keeps a request no free slot could send, and sends it by itself',async()=>{
  const {a,b,input,owner,sender,round,finish}=await shared();
  a.busyFor(1);
  expect((await a.execution.request(input)).state).toBe('sending');expect(owner()).toBeUndefined();
  await round();await until(()=>expect(sender()?.state).toBe('queued'));
  await finish();expect(b.calls).toHaveLength(1);
},20000);

it('does not call an unknown delivery unsent because a later try found no free slot',async()=>{
  const {a,input,owner}=await shared();
  a.loseReply();await a.execution.request(input);expect(owner()?.state).toBe('queued');
  a.busyFor(1);expect((await a.execution.request(input)).state).toBe('delivery-unknown');
},20000);

it('shows the owner\'s refusal as one, with its reason, and never sends it again',async()=>{
  const {a,b,group,alice,targetId,input,owner}=await shared();
  b.execution.revoke(group,targetId);
  const job=await a.execution.request(input);
  expect(job).toMatchObject({state:'denied',error:expect.stringContaining('has not granted')});
  await later(61_000);await a.execution.reconcile();await a.execution.request(input);
  expect(a.sent).toEqual(['submit']);
  // A copy still on its way gets the same no, also after new access was given.
  await b.execution.grant({groupId:group,botId:'bot',label:'Work',members:[alice],approval:false});
  await expect(b.execution.receive(group,b.service.member(group,alice),{op:'submit',id:input.id,targetId,text:input.text})).rejects.toThrow(/has not granted/);
  expect(owner()).toBeUndefined();
},20000);

it('says why the owner cannot take a request now, and delivers it once they can',async()=>{
  const {a,b,input,sender,owner,round,finish}=await shared();
  b.account('needs-setup');
  expect(await a.execution.request(input)).toMatchObject({state:'sending',error:expect.stringContaining('must finish provider setup')});
  await round();expect(a.sent).toHaveLength(2);expect(owner()).toBeUndefined();
  b.account('ready');
  await round();await until(()=>expect(sender()?.state).toBe('queued'));expect(sender()?.error).toBeUndefined();
  await finish();expect(b.calls).toHaveLength(1);
},20000);

it('delivers after the sender restarted in between, and runs once when the owner restarted too',async()=>{
  const {a,b,input,sender,owner,round,finish}=await shared();
  a.loseRequests(1);await a.execution.request(input);
  a.restart();expect(sender()?.state).toBe('delivery-unknown');
  a.loseReply();await round();await until(()=>expect(owner()?.state).toBe('queued'));
  await a.idle();expect(sender()?.state).toBe('delivery-unknown');
  b.restart();await round();await until(()=>expect(sender()?.state).toBe('queued'));
  await finish();expect(b.calls).toHaveLength(1);
},20000);

it('cancels a request that never arrived, and a late copy of it never starts',async()=>{
  const {a,b,group,alice,input,sender,owner}=await shared();
  a.loseRequests(1);await a.execution.request(input);
  await a.execution.cancel(group,input.id,false);
  expect(sender()?.state).toBe('cancelled');
  await expect(b.execution.receive(group,b.service.member(group,alice),{op:'submit',id:input.id,targetId:input.targetId,text:input.text})).rejects.toThrow(/cancelled/);
  await later(61_000);await a.execution.reconcile();await settle(b.execution);
  expect(a.sent).toEqual(['submit','cancel']);expect(owner()).toBeUndefined();expect(b.calls).toHaveLength(0);
},20000);

it('keeps a cancellation the owner could not be told yet, over a restart, and sends the request no more',async()=>{
  const {a,b,group,input,sender,owner,round}=await shared(true);
  a.loseReply();await a.execution.request(input);expect(owner()?.state).toBe('pending-approval');
  a.offline();await a.execution.cancel(group,input.id,false);expect(sender()?.state).toBe('cancel-requested');
  a.restart();a.online();
  await round();await until(()=>expect(sender()?.state).toBe('cancelled'));
  expect(owner()?.state).toBe('cancelled');expect(a.sent.filter(op=>op==='submit')).toHaveLength(1);
  await settle(b.execution);expect(b.calls).toHaveLength(0);
},20000);

it('does not admit a request cancelled while the owner was still checking it',async()=>{
  const {a,b,group,input,sender,owner}=await shared();
  const release=b.holdAdmission(),sending=a.execution.request(input);
  await until(()=>expect(a.sent).toEqual(['submit']));await new Promise(resolve=>setTimeout(resolve,50));
  await a.execution.cancel(group,input.id,false);release();await sending;
  expect(sender()?.state).toBe('cancelled');expect(owner()).toBeUndefined();
  await settle(b.execution);expect(b.calls).toHaveLength(0);
},20000);

it('lets no other member close a request that is not theirs',async()=>{
  const {b,c,group,bob,input,a,owner}=await shared();
  await expect(c.service.callExecution(group,bob,{op:'cancel',id:input.id})).rejects.toThrow();
  expect((await a.execution.request(input)).state).toBe('queued');expect(owner()?.state).toBe('queued');
  await settle(b.execution);expect(b.calls).toHaveLength(1);
},20000);

it('stops sending by itself after a day, says so, and sends again when a person asks',async()=>{
  const {a,b,input,sender,owner,round}=await shared();
  a.loseRequests(1);await a.execution.request(input);
  await later(24*60*60_000);await round();await round();
  expect(a.sent).toEqual(['submit','read','read']);expect(owner()).toBeUndefined();
  expect(sender()).toMatchObject({state:'delivery-unknown',error:expect.stringContaining('After a day')});
  expect((await a.execution.request(input)).state).toBe('queued');
  await settle(b.execution);expect(b.calls).toHaveLength(1);
},20000);

it('still learns after a day of a request the owner had all along',async()=>{
  const {a,b,input,sender,owner,round}=await shared();
  a.loseReply();await a.execution.request(input);
  await settle(b.execution);await until(()=>expect(owner()?.state).toBe('succeeded'));
  await later(3*24*60*60_000);await round();await until(()=>expect(sender()?.state).toBe('succeeded'));
  expect(sender()?.error).toBeUndefined();expect(a.sent).toEqual(['submit','read']);expect(b.calls).toHaveLength(1);
},20000);

it('keeps the owner\'s reason when it stops sending after a day',async()=>{
  const {a,b,input,sender,round}=await shared();
  b.account('needs-setup');await a.execution.request(input);
  await later(24*60*60_000);await round();
  expect(sender()?.error).toMatch(/must finish provider setup.*After a day/);
},20000);

it('takes a request while the account is being checked, and leaves the answer to its turn',async()=>{
  const {a,b,input,owner,finish}=await shared();
  b.account('checking');
  expect((await a.execution.request(input)).state).toBe('queued');
  expect(owner()?.target.ready).toBe(false);
  await finish();expect(b.calls).toHaveLength(1);
},20000);

it('tells an account nobody could ask from one that needs setup',()=>{
  expect(executionReadiness({state:'available'},true)).toEqual({ready:true});
  expect(executionReadiness({state:'unavailable',unconfirmed:'no-answer'},true)).toMatchObject({ready:false,unconfirmed:true,reason:expect.stringContaining('being checked')});
  expect(executionReadiness({state:'available',authenticated:false,unconfirmed:'last-use-refused'},true)).toEqual({ready:false,unconfirmed:true,reason:expect.stringContaining('must finish')});
  expect(executionReadiness({state:'available',authenticated:false},true)).toEqual({ready:false,reason:expect.stringContaining('must finish')});
  expect(executionReadiness({state:'unavailable',unconfirmed:'no-answer'},false).unconfirmed).toBeUndefined();
});

it('keeps sending after the clock was set back',async()=>{
  const {a,input,sender}=await shared();
  a.loseRequests(1);await a.execution.request(input);
  jump(-3*60*60_000);await a.execution.reconcile();await until(()=>expect(sender()?.state).toBe('queued'));
},20000);

it('repeats a lost cancellation at once, however long the request itself had waited',async()=>{
  const {a,b,group,input,sender,owner,round}=await shared(true);
  a.loseRequests(3);await a.execution.request(input);
  await round();await round();
  a.loseReply();await round();await until(()=>expect(owner()?.state).toBe('pending-approval'));await a.idle();
  a.loseRequests(1);await a.execution.cancel(group,input.id,false);expect(sender()?.state).toBe('cancel-requested');
  await later(2_100);await a.execution.reconcile();await until(()=>expect(sender()?.state).toBe('cancelled'));
  expect(owner()?.state).toBe('cancelled');expect(b.calls).toHaveLength(0);
},20000);

it('never starts a cancelled request whose copy arrives after the owner restarted',async()=>{
  const {a,b,group,input,sender,owner}=await shared();
  const release=a.holdSubmits(),sending=a.execution.request(input);
  await a.execution.cancel(group,input.id,false);expect(sender()?.state).toBe('cancelled');
  b.restart();release();await sending;await settle(b.execution);
  expect(owner()).toBeUndefined();expect(b.calls).toHaveLength(0);expect(sender()?.state).toBe('cancelled');
},20000);

it('keeps a cancellation when an answer sent before it comes in after it',async()=>{
  const {a,b,group,input,sender,round}=await shared(true);
  const {release,held}=a.holdNextReply(),sending=a.execution.request(input);await held;
  a.loseRequests(1);await a.execution.cancel(group,input.id,false);
  release();await sending;expect(sender()?.state).toBe('cancel-requested');
  await round();await until(()=>expect(sender()?.state).toBe('cancelled'));
  await settle(b.execution);expect(b.calls).toHaveLength(0);
},20000);

it('keeps a request it took waiting for the owner to sign in, says so, and then runs it once',async()=>{
  const {a,b,input,sender,owner,round,finish}=await shared();
  b.account('checking');expect((await a.execution.request(input)).state).toBe('queued');
  b.account('needs-setup');await b.execution.reconcile();
  expect(owner()).toMatchObject({state:'queued',error:expect.stringContaining('must finish provider setup')});
  // The account is not asked again at every tick.
  b.account('ready');await b.execution.reconcile();expect(b.calls).toHaveLength(0);
  await round();await until(()=>expect(sender()).toMatchObject({state:'queued',error:expect.stringContaining('must finish provider setup')}));
  await finish();expect(b.calls).toHaveLength(1);
  expect(owner()?.error).toBeUndefined();expect(sender()?.error).toBeUndefined();
},20000);

it('says why a waiting request ended, not what it had waited for',async()=>{
  const {a,b,group,alice,targetId}=await shared();
  const member=b.service.member(group,alice),ids=[randomUUID(),randomUUID()],read=async(id:string)=>{const reply=await b.execution.receive(group,member,{op:'read',id});return reply.kind==='job'?reply.job:undefined;};
  b.account('checking');for(const id of ids)await b.execution.receive(group,member,{op:'submit',id,targetId,text:'Waits'});
  b.account('needs-setup');await b.execution.reconcile();
  // One check of the account answers for both.
  expect(b.checks).toBe(1);for(const id of ids)expect(await read(id)).toMatchObject({state:'queued',error:expect.stringContaining('must finish')});
  await b.execution.receive(group,member,{op:'cancel',id:ids[0]!});expect(await read(ids[0]!)).toMatchObject({state:'cancelled'});expect((await read(ids[0]!))?.error).toBeUndefined();
  b.changeConfig();b.account('ready');await b.execution.reconcile();
  expect(await read(ids[1]!)).toMatchObject({state:'cancelled',error:expect.stringContaining('configuration or permission changed')});
  expect(b.calls).toHaveLength(0);expect(a.calls).toHaveLength(0);
},20000);

it('keeps room for one bot while the queue of another is full',async()=>{
  const {b,group,alice,targetId}=await shared(true);
  const member=b.service.member(group,alice),other=await b.execution.grant({groupId:group,botId:'other bot',label:'Other',members:[alice],approval:true});
  for(let i=0;i<32;i++)await b.execution.receive(group,member,{op:'submit',id:randomUUID(),targetId,text:'Waits'});
  await expect(b.execution.receive(group,member,{op:'submit',id:randomUUID(),targetId,text:'One more'})).rejects.toThrow(/full/);
  const reply=await b.execution.receive(group,member,{op:'submit',id:randomUUID(),targetId:other,text:'Elsewhere'});
  expect(reply.kind==='job'&&reply.job.state).toBe('pending-approval');
},20000);

/** An owner with several requests at once, given and read without the network. */
async function owner(approval=false){
  const all=await shared(approval),{b,group,alice,targetId}=all,from=(key:string)=>b.service.member(group,key);
  const submit=async(target=targetId,who=alice)=>{const id=randomUUID();await b.execution.receive(group,from(who),{op:'submit',id,targetId:target,text:'Do this'});return id;};
  const read=async(id:string,who=alice)=>{const reply=await b.execution.receive(group,from(who),{op:'read',id});if(reply.kind!=='job')throw new Error('no job');return reply.job;};
  const share=(botId:string,members=[alice])=>b.execution.grant({groupId:group,botId,label:'Other',members,approval});
  /** Several rounds without a sign-in, so the wait has grown to its longest. */
  const waits=async()=>{b.account('needs-setup');for(let i=0;i<8;i++){await b.execution.reconcile();await later(61_000);}await b.execution.reconcile();};
  return {...all,submit,read,share,waits};
}

it('starts what is new or just approved at once, however long the bot had waited for a sign-in',async()=>{
  const {b,group,submit,read,waits}=await owner();
  b.account('checking');const first=await submit();await waits();
  b.account('ready');const second=await submit();await b.execution.reconcile();
  // The answer for the new one is the answer for the one that waited, too.
  await settle(b.execution);expect(b.calls.map(job=>job.id).sort()).toEqual([first,second].sort());
  expect((await read(first)).state).toBe('succeeded');
  const other=await owner(true);
  other.b.account('checking');const [old,later1]=[await other.submit(),await other.submit()];await other.b.execution.decide(other.group,old,true);await other.waits();
  other.b.account('ready');await other.b.execution.decide(other.group,later1,true);await settle(other.b.execution);
  expect(other.b.calls.map(job=>job.id)).toContain(later1);expect(group).not.toBe(other.group);
},20000);

it('drops the sign-in reason of everything queued once the account answers',async()=>{
  const {b,submit,read}=await owner();
  b.account('checking');const ids=[await submit(),await submit()];
  b.account('needs-setup');await b.execution.reconcile();for(const id of ids)expect((await read(id)).error).toContain('must finish');
  b.account('ready');b.slots(1);await later(2100);await b.execution.reconcile();
  expect(b.calls.map(job=>job.id)).toEqual([ids[0]]);
  expect(await read(ids[1]!)).toMatchObject({state:'queued'});expect((await read(ids[1]!)).error).toBeUndefined();
},20000);

it('lets one account answer only for its own bot, and each request end by its own age',async()=>{
  const {b,group,submit,read,share}=await owner(true),other=await share('other bot');
  // The younger one stands first: a person approved it half a day later.
  const young=await submit(),old=await submit(),elsewhere=await submit(other);
  await b.execution.decide(group,old,true);await later(12*60*60_000);for(const id of [young,elsewhere])await b.execution.decide(group,id,true);
  b.account('needs-setup','bot');await later(12*60*60_000);b.hang();await settle(b.execution);
  expect(await read(old)).toMatchObject({state:'failed',error:expect.stringContaining('within a day')});
  expect(await read(young)).toMatchObject({state:'queued',error:expect.stringContaining('must finish')});
  expect(await read(elsewhere)).toMatchObject({state:'running'});expect((await read(elsewhere)).error).toBeUndefined();
},20000);

it('keeps the reason of who ended a running request first, and does not stop it at every tick',async()=>{
  const {b,group,submit,read}=await owner();b.hang();b.stopsLater();
  const byPerson=await submit(),byChange=await submit();await settle(b.execution);
  await b.execution.cancel(group,byPerson,true);b.changeConfig();await settle(b.execution);
  await b.execution.cancel(group,byChange,true);await settle(b.execution);
  // The stop had no effect and the permission is gone: it is repeated, but not at every tick.
  for(let i=0;i<6;i++)await b.execution.reconcile();expect(b.stops.filter(id=>id===byPerson)).toHaveLength(2);
  await later(2100);await b.execution.reconcile();expect(b.stops.filter(id=>id===byPerson)).toHaveLength(3);
  for(const task of b.tasks.values())task.busy=false;await settle(b.execution);
  expect(await read(byPerson)).toMatchObject({state:'cancelled'});expect((await read(byPerson)).error).toBeUndefined();
  expect(await read(byChange)).toMatchObject({state:'cancelled',error:expect.stringContaining('configuration or permission changed')});
},20000);

it('ends what waits or runs when sharing pauses, says so, and starts nothing of it afterwards',async()=>{
  const {a,b,group,input,sender,submit,read,round}=await owner();b.hang();
  const running=await submit();await settle(b.execution);b.slots(0);await a.execution.request(input);
  b.service.setEnabled(group,false);await b.execution.reconcile();
  // The owner cannot hear this while sharing is paused.
  await a.execution.cancel(group,input.id,false);expect(sender()?.state).toBe('cancel-requested');
  b.service.setEnabled(group,true);b.slots(9);await settle(b.execution);
  for(const id of [running,input.id])expect(await read(id)).toMatchObject({state:'cancelled',error:expect.stringMatching(/was ended.*paused/)});
  expect(b.calls.map(job=>job.id)).toEqual([running]);
  await round();await until(()=>expect(sender()?.state).toBe('cancelled'));
},20000);

it('counts open requests per bot, not per permission, and says when its records are full',async()=>{
  const {b,group,alice,chris,submit,share,targetId}=await owner(true),second=await share('bot',[chris]);
  for(let i=0;i<32;i++)await submit();
  await expect(submit(second,chris)).rejects.toThrow(/queue for this bot is full/);
  const path=join(b.directory,'collaboration/execution.json'),state=JSON.parse(readFileSync(path,'utf8'));
  state.incoming=Array.from({length:2000},()=>({...state.incoming[0],id:randomUUID(),state:'succeeded'}));writeFileSync(path,JSON.stringify(state));b.restart();
  await expect(b.execution.receive(group,b.service.member(group,alice),{op:'submit',id:randomUUID(),targetId,text:'More'})).rejects.toThrow(/2000 shared requests/);
},20000);

it('ends a request whose owner did not sign in for a day',async()=>{
  const {a,b,input,owner}=await shared();
  b.account('checking');await a.execution.request(input);b.account('needs-setup');
  await later(24*60*60_000);await b.execution.reconcile();
  expect(owner()).toMatchObject({state:'failed',error:expect.stringContaining('within a day')});expect(b.calls).toHaveLength(0);
},20000);

it('asks for a cancellation once it was heard, and then only how it went',async()=>{
  const {a,b,group,input,sender,owner,round}=await shared();
  b.hang();await a.execution.request(input);await settle(b.execution);
  let stopped!:()=>void;b.stopWith(new Promise<void>(resolve=>{stopped=resolve;}));
  a.loseReply();const cancelling=a.execution.cancel(group,input.id,false);await until(()=>expect(owner()?.state).toBe('cancel-requested'));
  // A second word of it, while the first stop runs, starts no second stop.
  const member=b.service.member(group,a.service.localMember(group).publicKey);
  const again=await b.execution.receive(group,member,{op:'cancel',id:input.id});
  expect(again.kind==='job'&&again.job.state).toBe('cancel-requested');expect(b.stops).toHaveLength(1);
  stopped();await cancelling;expect(owner()?.state).toBe('cancelled');
  await round();await until(()=>expect(sender()?.state).toBe('cancelled'));
},20000);

it('only asks how a cancellation went once the owner has heard it',async()=>{
  const {a,b,group,input,sender,round}=await shared();
  b.hang();await a.execution.request(input);await settle(b.execution);
  b.stopsLater();await a.execution.cancel(group,input.id,false);expect(sender()?.state).toBe('cancel-requested');
  await round();expect(a.sent).toEqual(['submit','cancel','read']);expect(b.stops).toHaveLength(1);
  b.tasks.get(b.calls[0]!.threadId!)!.busy=false;await b.execution.reconcile();
  await round();await until(()=>expect(sender()?.state).toBe('cancelled'));
},20000);

it('keeps the outcome when an older answer comes in late',async()=>{
  const {a,group,input,sender,round}=await shared(true);
  await a.execution.request(input);
  const {release,held}=a.holdNextReply();await round(true);await held;
  await a.execution.cancel(group,input.id,false);expect(sender()?.state).toBe('cancelled');
  release();await a.idle();expect(sender()?.state).toBe('cancelled');
},20000);

it('has one copy of a request on its way at a time',async()=>{
  const {a,input}=await shared();
  const release=a.holdSubmits(),both=Promise.all([a.execution.request(input),a.execution.request(input)]);
  await a.execution.reconcile();release();await both;
  expect(a.sent).toEqual(['submit']);
},20000);

it('sends its requests although work of its own cannot continue',async()=>{
  const {a,b,group,bob,input,sender}=await shared();
  const own=await a.execution.grant({groupId:group,botId:'bot',label:'Alice',members:[bob],approval:false});
  await a.execution.receive(group,a.service.member(group,bob),{op:'submit',id:randomUUID(),targetId:own,text:'Stuck'});
  await a.execution.receive(group,a.service.member(group,bob),{op:'submit',id:randomUUID(),targetId:own,text:'Next in line'});
  a.prepareFails(1);a.loseRequests(1);await a.execution.request(input);
  await later(2_100);await a.execution.reconcile();
  await until(()=>expect(sender()?.state).toBe('queued'));expect(a.calls.map(job=>job.text)).toEqual(['Next in line']);
  await settle(b.execution);expect(b.calls).toHaveLength(1);
},20000);

it('keeps one member\'s cancellations apart from another\'s',async()=>{
  const {b,group,alice,chris}=await fixture();
  const target=await b.execution.grant({groupId:group,botId:'bot',label:'Work',members:[alice,chris],approval:false});
  const from=(key:string)=>b.service.member(group,key),id=randomUUID();
  const full=Array.from({length:500},()=>({groupId:group,requesterKey:chris,id:randomUUID(),until:Date.now()+60_000}));
  writeFileSync(join(b.directory,'collaboration/execution-cancelled.json'),JSON.stringify(full));b.restart();
  await expect(b.execution.receive(group,from(chris),{op:'cancel',id:randomUUID()})).rejects.toThrow(/Too many/);
  await expect(b.execution.receive(group,from(alice),{op:'cancel',id})).rejects.toThrow(/before it arrived/);
  await expect(b.execution.receive(group,from(alice),{op:'submit',id,targetId:target,text:'Too late'})).rejects.toThrow(/before it arrived/);
  await settle(b.execution);expect(b.calls).toHaveLength(0);
},20000);

/** Fills a computer with finished records, the first one the oldest. */
async function records(peer:Peer,box:'incoming'|'outgoing',template:ExecutionJob,change:(index:number)=>object=()=>({}),count=2000){
  const path=join(peer.directory,'collaboration/execution.json'),state=JSON.parse(readFileSync(path,'utf8')),start=Date.now()-3*DAY;
  state[box]=Array.from({length:count},(_,index)=>({...template,id:randomUUID(),...(box==='incoming'?{threadId:randomUUID(),roomThreadId:randomUUID(),published:true}:{}),state:'succeeded',result:'Done',createdAt:start+index,updatedAt:start+index,...change(index)}));
  writeFileSync(path,JSON.stringify(state));peer.restart();return state[box] as ExecutionJob[];
}
const kept=(peer:Peer,box:'incoming'|'outgoing')=>JSON.parse(readFileSync(join(peer.directory,'collaboration/execution.json'),'utf8'))[box] as Array<ExecutionJob&{endedAt?:number}>;
const DAY=24*60*60_000;
/** After a restart the shared bots are known again once their owner answered. */
async function listed(peer:Peer,group:string){for(const deadline=performance.now()+5000;performance.now()<deadline;await new Promise(resolve=>setTimeout(resolve,10)))if((await peer.execution.status(group)).peers.some(value=>value.targets.length))return;}

it('makes room for new work by letting the oldest finished records go, also where 2000 are there already',async()=>{
  const {a,b,input,owner,finish}=await shared();
  await a.execution.request(input);await finish();
  const before=await records(b,'incoming',owner()!),again={...input,id:randomUUID()};
  expect((await a.execution.request(again)).state).toBe('queued');
  const after=kept(b,'incoming');expect(after).toHaveLength(1901);
  expect(after.slice(0,1900).map(job=>job.id)).toEqual(before.slice(100).map(job=>job.id));
  // An older version refuses a state with a field it does not know.
  expect(Object.keys(JSON.parse(readFileSync(join(b.directory,'collaboration/execution.json'),'utf8'))).sort()).toEqual(['grants','incoming','outgoing','version']);
  await settle(b.execution);expect(b.calls).toHaveLength(2);
},20000);

it('never lets open, unpublished or recent records go, and says so when nothing else is left',async()=>{
  const {b,input,owner:first,a,submit}=await owner(true);await a.execution.request(input);const now=Date.now(),template=first()!;
  for(const change of [{state:'pending-approval',botId:'another bot'},{published:false},{updatedAt:now-DAY+60_000}]){
    const before=await records(b,'incoming',template,index=>index===7?{}:change);
    await submit();const after=kept(b,'incoming');
    expect(after).toHaveLength(2000);expect(after.map(job=>job.id)).not.toContain(before[7]!.id);expect(after.slice(0,1999).map(job=>job.id)).toEqual(before.filter((_,index)=>index!==7).map(job=>job.id));
    const refusal=await submit().catch((error:unknown)=>error);
    expect(refusal).toMatchObject({final:false,message:expect.stringMatching(/2000 shared requests.*open or ended less than a day ago/)});expect(kept(b,'incoming')).toHaveLength(2000);
  }
},20000);

it('lets go first what the requester has read, then what is no longer listed',async()=>{
  const {a,b,input,owner:first,submit}=await owner(true);await a.execution.request(input);const template=first()!;
  // The first 50 have not been read by their requester.
  const before=await records(b,'incoming',template,index=>index<50?{}:{told:true});
  await submit();const ids=new Set(kept(b,'incoming').map(job=>job.id));
  expect(before.filter(job=>!ids.has(job.id)).map(job=>job.id)).toEqual(before.slice(50,150).map(job=>job.id));
  // Nothing else may go: then also those the list still shows.
  const listed=await records(b,'incoming',template,index=>index<1930?{updatedAt:Date.now()}:{});
  await submit();const left=new Set(kept(b,'incoming').map(job=>job.id));
  expect(listed.filter(job=>!left.has(job.id)).map(job=>job.id)).toEqual(listed.slice(1930).map(job=>job.id));
  // The oldest ones are the only ones of their groups, so those lists still show them.
  const mixed=await records(b,'incoming',template,index=>index<1000?{groupId:randomUUID()}:{});
  await submit();const now=new Set(kept(b,'incoming').map(job=>job.id));
  expect(mixed.filter(job=>!now.has(job.id)).map(job=>job.id)).toEqual(mixed.slice(1000,1100).map(job=>job.id));
},20000);

it('notes that the requester has read how a request ended',async()=>{
  const {a,b,input,owner,finish}=await shared();
  await a.execution.request(input);await settle(b.execution);
  expect(owner()).toMatchObject({state:'succeeded'});expect(owner()).not.toHaveProperty('told');
  await finish();expect(owner()).toMatchObject({told:true});
},20000);

it('never runs a request again whose record is gone, and answers with how it ended',async()=>{
  const {b,group,alice,chris,input,owner:first,a,submit}=await owner();
  await a.execution.request(input);await settle(b.execution);const template=first()!;
  const gone=await records(b,'incoming',template,index=>index===0?{id:input.id,threadId:'old-task'}:index===1?{state:'cancelled',result:undefined}:{});
  await submit();await settle(b.execution);const calls=b.calls.length,member=b.service.member(group,alice);
  for(const restarted of [false,true]){
    if(restarted)b.restart();
    const submitted={op:'submit' as const,id:input.id,targetId:input.targetId,text:input.text};
    for(const command of [submitted,{op:'read' as const,id:input.id},{op:'cancel' as const,id:input.id}])
      expect(await b.execution.receive(group,member,command)).toEqual({kind:'ended',state:'succeeded',published:true});
    expect(await b.execution.receive(group,member,{op:'read',id:gone[1]!.id})).toEqual({kind:'ended',state:'cancelled',published:false});
    await expect(b.execution.receive(group,b.service.member(group,chris),submitted)).rejects.toThrow(/another person/);
    expect(()=>b.execution.assertThread('old-task')).toThrow(/no longer authorized/);
    await settle(b.execution);expect(b.calls).toHaveLength(calls);
  }
},20000);

it('takes over how a request ended whose record the owner no longer keeps, also when it asks for a cancellation',async()=>{
  for(const cancels of [false,true]){
    const {a,b,group,input,sender,owner,round}=await shared();
    a.loseReply();await a.execution.request(input);await settle(b.execution);expect(owner()?.state).toBe('succeeded');
    await records(b,'incoming',owner()!,index=>index===0?{id:input.id}:{});
    await b.execution.receive(group,b.service.member(group,a.service.localMember(group).publicKey),{op:'submit',id:randomUUID(),targetId:input.targetId,text:'Another'});
    if(cancels)await a.execution.cancel(group,input.id,false);else await round();
    expect(sender()).toMatchObject({state:'succeeded',error:expect.stringMatching(/no longer keeps.*shared conversation/)});
    const sent=a.sent.length;await later(61_000);await a.execution.reconcile();await a.idle();expect(a.sent).toHaveLength(sent);
  }
},20000);

it('makes room on the requesting computer too, by when it learned of the end',async()=>{
  const {a,b,input,sender,finish}=await shared();
  await a.execution.request(input);await settle(b.execution);await later(3*DAY);await finish();
  // The owner's time of the end is three days old, this computer learned it now.
  expect(kept(a,'outgoing')[0]!.endedAt).toBeGreaterThan(Date.now()-60_000);
  const before=await records(a,'outgoing',sender()!,index=>index<10?{endedAt:Date.now()}:{endedAt:undefined});
  await listed(a,input.groupId);
  await a.execution.request({...input,id:randomUUID()});const ids=kept(a,'outgoing').map(job=>job.id);
  expect(ids).toHaveLength(1901);expect(ids.slice(0,1900)).toEqual([...before.slice(0,10),...before.slice(110)].map(job=>job.id));
  await records(a,'outgoing',sender()??before[0]!,()=>({endedAt:Date.now()}));
  await listed(a,input.groupId);
  await expect(a.execution.request({...input,id:randomUUID()})).rejects.toThrow(/open or ended less than a day ago/);
},20000);

it('counts the day of a request that a restart ended from that restart',async()=>{
  const {a,b,input,owner}=await shared();b.hang();
  await a.execution.request(input);await settle(b.execution);await later(3*DAY);b.restart();
  expect(owner()).toMatchObject({state:'uncertain',updatedAt:Date.now()});
},20000);

it('stops with a way out when it cannot read which requests ended, and keeps a record that is still there',async()=>{
  const {a,b,group,alice,input,finish}=await shared(),path=join(b.directory,'collaboration/execution-finished.json');
  await a.execution.request(input);await finish();
  // Written before the record went, then the computer stopped.
  writeFileSync(path,JSON.stringify([{id:input.id,who:'x',state:'cancelled',published:false}]));b.restart();
  expect(await b.execution.receive(group,b.service.member(group,alice),{op:'read',id:input.id})).toMatchObject({kind:'job',job:{state:'succeeded'}});
  writeFileSync(path,'broken');b.restart();
  expect((await b.execution.status(group)).error).toMatch(/execution-finished\.json.*backup.*move it away/);
  await expect(b.execution.receive(group,b.service.member(group,alice),{op:'read',id:input.id})).rejects.toThrow(/need repair/);
},20000);

it('lists every open request, however many came after it',async()=>{
  const {a,b,group,input,owner:first}=await owner(true);await a.execution.request(input);
  const all=await records(b,'incoming',first()!,index=>index===3?{state:'pending-approval'}:{},200);
  expect((await b.execution.status(group)).incoming.map(job=>job.id)).toEqual([all[3]!,...all.slice(150)].map(job=>job.id));
},20000);

const WAITS=/^Waiting to hear from Alice's computer/;
const interruptions:Array<[string,(peer:Peer,group:string,meanwhile:()=>Promise<void>)=>Promise<void>]>=[
  ['a restart',async(peer,_group,meanwhile)=>{await meanwhile();peer.restart();}],
  ['sleep',async(_peer,_group,meanwhile)=>{await meanwhile();jump(10*60_000);}],
  ['a clock set back',async(_peer,_group,meanwhile)=>{await meanwhile();jump(-10*60_000);}],
  ['a private network that was off',async(peer,_group,meanwhile)=>{peer.offline();await meanwhile();await later(60_000);peer.online();}],
  ['a lost connection of its own',async(peer,_group,meanwhile)=>{peer.losesTailscale();await meanwhile();await later(60_000);peer.findsTailscale();}],
];
it.each(interruptions)('starts nothing after %s that was cancelled meanwhile, and says what it waits for',async(_name,interrupt)=>{
  const {a,b,group,input,sender,owner,round}=await shared();
  b.slots(0);await a.execution.request(input);
  await interrupt(b,group,async()=>{a.offline();await a.execution.cancel(group,input.id,false);});
  b.slots(9);await settle(b.execution);await later(5*60_000);await settle(b.execution);
  expect(b.calls).toHaveLength(0);expect(owner()).toMatchObject({state:'queued',error:expect.stringMatching(WAITS)});
  a.online();await round();await until(()=>expect(sender()?.state).toBe('cancelled'));
  await settle(b.execution);expect(b.calls).toHaveLength(0);expect(owner()?.state).toBe('cancelled');expect(owner()?.error).toBeUndefined();
},20000);
it.each(interruptions)('starts once after %s, as soon as the requester was heard about it',async(_name,interrupt)=>{
  const {a,b,group,input,owner,round,finish}=await shared();
  b.slots(0);await a.execution.request(input);await interrupt(b,group,async()=>{});
  b.slots(9);await settle(b.execution);expect(b.calls).toHaveLength(0);expect(owner()?.error).toMatch(WAITS);
  await round();expect(owner()?.error).toBeUndefined();await finish();expect(b.calls).toHaveLength(1);
},20000);

it('runs what was sent in the evening though the requester is gone, over a night of small interruptions',async()=>{
  const {a,b,group,input}=await shared(true);
  await a.execution.request(input);a.offline();
  await later(60_000);b.statusFails(1);await later(60_000);
  b.losesTailscale();await later(10_000);b.findsTailscale();await later(60_000);
  jump(5000);await b.execution.watch();jump(-5000);await b.execution.watch();
  await later(8*60*60_000);await b.execution.decide(group,input.id,true);await settle(b.execution);expect(b.calls).toHaveLength(1);
},20000);

it('waits for the requester when the owner approves after sleeping',async()=>{
  const {a,b,group,input,owner}=await shared(true);
  await a.execution.request(input);a.offline();jump(30*60_000);await later(60_000);
  await b.execution.decide(group,input.id,true);await settle(b.execution);
  expect(b.calls).toHaveLength(0);expect(owner()).toMatchObject({state:'queued',error:expect.stringMatching(WAITS)});
},20000);

it('does not take a message from before the sleep for one after it',async()=>{
  const {b,submit,read}=await owner();b.slots(0);const id=await submit();
  jump(4*60_000);await read(id);const late=await submit();b.slots(9);await settle(b.execution);
  expect(b.calls).toHaveLength(0);expect((await read(id)).error).toMatch(WAITS);
  await later(40_000);await settle(b.execution);expect(b.calls).toHaveLength(0);
  await read(id);await read(late);await settle(b.execution);expect(b.calls).toHaveLength(2);
},20000);

it('starts nothing when the interruption came during the check of the account',async()=>{
  const {b,submit,read}=await owner();const id=await submit();
  const release=b.holdDispatchCheck(),checking=b.execution.reconcile();await Promise.resolve();
  jump(60_000);release();await checking;await settle(b.execution);
  expect(b.calls).toHaveLength(0);await later(40_000);await read(id);await settle(b.execution);expect(b.calls).toHaveLength(1);
},20000);

it('waits a day at most to hear from the requester, over restarts, and not for the time before',async()=>{
  const {a,b,input,owner}=await shared();
  b.slots(0);await a.execution.request(input);a.offline();await later(2*DAY);
  b.slots(9);b.restart();await settle(b.execution);expect(owner()?.state).toBe('queued');
  await later(DAY/2);b.restart();await settle(b.execution);expect(owner()?.state).toBe('queued');
  await later(DAY/2);await settle(b.execution);
  expect(owner()).toMatchObject({state:'failed',error:expect.stringMatching(/within a day.*Alice's computer/)});expect(b.calls).toHaveLength(0);
},30000);

it('keeps what one request waits for apart from another of the same bot',async()=>{
  const {b,chris,submit,read,share,group}=await owner(),target=await share('bot',[chris]);
  b.slots(0);const heard=await submit(),unheard=await submit(target,chris);b.restart();b.slots(9);b.account('needs-setup');
  await read(heard);await settle(b.execution);
  const listed=async(id:string)=>(await b.execution.status(group)).incoming.find(job=>job.id===id);
  expect((await listed(heard))?.error).toMatch(/finish provider setup/);expect((await listed(unheard))?.error).toMatch(/hear from Chris's computer/);
  b.account('ready');await later(61_000);await settle(b.execution);
  expect(b.calls.map(job=>job.id)).toEqual([heard]);expect((await listed(unheard))?.error).toMatch(/hear from Chris's computer/);
},20000);

it('says at once that a cancellation was not heard yet, until it was',async()=>{
  const {a,b,group,input,sender}=await shared();const NOT_HEARD=/has not heard this yet\. If the work starts before that, it is stopped then\./;
  b.slots(0);b.hang();await a.execution.request(input);
  // An answer from before the cancellation comes in after it.
  const {release,held}=a.holdNextReply();await later(61_000);await a.execution.reconcile();await held;
  a.offline();await a.execution.cancel(group,input.id,false);
  expect(sender()).toMatchObject({state:'cancel-requested',error:expect.stringMatching(NOT_HEARD)});
  release();await a.idle();expect(sender()).toMatchObject({state:'cancel-requested',error:expect.stringMatching(NOT_HEARD)});
  a.online();await a.execution.cancel(group,input.id,false);expect(sender()?.state).toBe('cancelled');expect(sender()?.error).toBeUndefined();
},20000);

it('says that it waits to hear from the requester also while the bot is busy, and leaves the account alone',async()=>{
  const {b,submit,group}=await owner();b.slots(0);const id=await submit();b.restart();await settle(b.execution);
  expect((await b.execution.status(group)).incoming.find(job=>job.id===id)?.error).toMatch(WAITS);
  b.slots(9);await settle(b.execution);expect(b.checks).toBe(0);
},20000);

it('knows by its own ticks that it was reachable all along',async()=>{
  const {b,submit}=await owner();b.slots(0);await submit();
  for(let i=0;i<10;i++){jump(10_000);await b.execution.reconcile();await new Promise(resolve=>setTimeout(resolve,0));}
  b.slots(9);await settle(b.execution);expect(b.calls).toHaveLength(1);
},20000);

const refusals:Array<[string,(all:Awaited<ReturnType<typeof shared>>,others:string)=>Promise<()=>void>]>=[
  ['had sharing paused, too briefly for a tick,',async({b,group})=>{b.service.setEnabled(group,false);return()=>b.service.setEnabled(group,true);}],
  ['was in maintenance',async({b})=>{b.maintenance(true);await b.execution.reconcile();return()=>b.maintenance(false);}],
  ['could not tell whether it was connected',async({b})=>{b.statusFails(1);return()=>{};}],
  ['was answering others',async({b,c,group,bob},targetId)=>{
    const release=b.holdAdmission();
    for(let i=0;i<4;i++)void c.service.callExecution(group,bob,{op:'submit',id:randomUUID(),targetId,text:'Busy'}).catch(()=>{});
    await until(()=>expect((b.service as unknown as {inbound:number}).inbound).toBe(4));return release;
  }],
];
it.each(refusals)('carries out a cancellation that came in while the owner\'s computer %s and did not take it',async(_name,refuse)=>{
  const all=await shared(),{a,b,c,group,alice,bob,chris,input,sender,owner}=all,others=await b.execution.grant({groupId:group,botId:'bot',label:'For Chris',members:[chris],approval:false});
  b.hang();const running={...input,id:randomUUID()},evening={...input,id:randomUUID()},unseen=randomUUID();
  await a.execution.request(running);await settle(b.execution);b.slots(0);await a.execution.request(input);await a.execution.request(evening);
  const over=await refuse(all,others),turnedAway=async(id:string)=>{if(_name.startsWith('could not'))b.statusFails(1);await expect(a.service.callExecution(group,bob,{op:'cancel',id})).rejects.toThrow(/could not accept/);};
  await turnedAway(running.id);await turnedAway(unseen);
  // Nobody may cancel what is not theirs, whatever happens to the message.
  if(_name.startsWith('could not'))b.statusFails(1);await c.service.callExecution(group,bob,{op:'cancel',id:evening.id}).catch(()=>{});
  if(_name.startsWith('could not'))b.statusFails(1);await a.execution.cancel(group,input.id,false);
  expect(owner()?.state).toBe('queued');expect(sender()).toMatchObject({state:'cancel-requested',error:expect.stringMatching(/not heard this yet/)});
  a.offline();over();b.slots(9);await settle(b.execution);await settle(b.execution);
  const state=(id:string)=>kept(b,'incoming').find(job=>job.id===id)?.state;
  expect([state(running.id),owner()?.state,state(evening.id)]).toEqual(['cancelled','cancelled','running']);
  expect(b.calls.filter(job=>job.targetId!==others).map(job=>job.id)).toEqual([running.id,evening.id]);expect(b.stops).toEqual([running.id]);
  await expect(b.execution.receive(group,b.service.member(group,alice),{op:'submit',id:unseen,targetId:input.targetId,text:'Late'})).rejects.toThrow(/cancelled before it arrived/);
  // The others have been answered, so there is a place for this message.
  await until(()=>expect((b.service as unknown as {inbound:number}).inbound).toBe(0));
  a.online();await a.execution.cancel(group,input.id,false);expect(sender()?.state).toBe('cancelled');expect(sender()?.error).toBeUndefined();
},20000);

it('does not start what a cancellation is waiting for, however late an older message about it comes in',async()=>{
  const {a,b,group,bob,submit,read}=await owner();const id=await submit();
  const release=b.holdDispatchCheck(),checking=b.execution.reconcile();await Promise.resolve();
  b.service.setEnabled(group,false);await a.service.callExecution(group,bob,{op:'cancel',id}).catch(()=>{});b.service.setEnabled(group,true);
  await read(id);release();await checking;expect(b.calls).toHaveLength(0);
  await settle(b.execution);expect(b.calls).toHaveLength(0);expect((await read(id)).state).toBe('cancelled');
},20000);

it('writes nothing for a message that is not from a member',async()=>{
  const {b,group,create}=await fixture(),stranger=create('Eve',5);
  for(const raw of [undefined,{groupId:group},{groupId:group,from:'x'},{groupId:randomUUID(),from:b.service.localMember(group).publicKey}])await stranger.service.turnedAway(raw);
  expect(existsSync(join(stranger.directory,'collaboration/identity.json'))).toBe(false);
  await expect(b.service.handlePeer({groupId:group,from:'x'})).rejects.toThrow();expect(b.service.waitingCancels(group)).toEqual([]);
},20000);

it('leaves requests as they are during maintenance, and goes on with them afterwards',async()=>{
  const {b,submit,read}=await owner();b.hang();const running=await submit();await settle(b.execution);b.slots(0);const waiting=await submit();
  b.maintenance(true);await settle(b.execution);b.maintenance(false);
  expect((await read(running)).state).toBe('running');expect(await read(waiting)).toMatchObject({state:'queued'});expect(b.stops).toHaveLength(0);
  b.slots(9);await settle(b.execution);expect(b.calls.map(job=>job.id)).toEqual([running,waiting]);
},20000);

it('gives the owner a day to sign in from when the requester was heard again',async()=>{
  const {b,submit,read}=await owner();b.slots(0);const id=await submit();b.restart();await settle(b.execution);
  await later(DAY-60_000);await read(id);await later(2*60_000);b.slots(9);b.account('needs-setup');await settle(b.execution);
  expect(await read(id)).toMatchObject({state:'queued',error:expect.stringContaining('must finish provider setup')});
  await later(DAY);await settle(b.execution);expect((await read(id)).state).toBe('failed');
},20000);

it('ends requests when a policy forbids sharing, unlike maintenance',async()=>{
  const {b,submit}=await owner();b.hang();const running=await submit();await settle(b.execution);b.slots(0);await submit();
  b.forbid();await settle(b.execution);
  expect(kept(b,'incoming').map(job=>job.state)).toEqual(['cancelled','cancelled']);expect(b.stops).toEqual([running]);
},20000);

it('goes on with other work while a kept cancellation still stops its own',async()=>{
  const {a,b,group,bob,submit}=await owner();b.hang();const first=await submit(),second=await submit();await settle(b.execution);
  b.stopWith(new Promise(()=>{}));
  for(const id of [first,second]){b.statusFails(1);await a.service.callExecution(group,bob,{op:'cancel',id}).catch(()=>{});}
  const third=await submit();void b.execution.reconcile();
  await until(()=>expect(b.calls.map(job=>job.id)).toEqual([first,second,third]));
  await until(()=>expect(kept(b,'incoming').map(job=>job.state)).toEqual(['cancel-requested','cancelled','running']));
  // Its requester has not read yet how it ended.
  expect(kept(b,'incoming')[1]).not.toHaveProperty('told');
},20000);

it('leaves other messages that were turned away to their sender',async()=>{
  const {a,b,group,bob,input}=await shared();
  b.slots(0);await a.execution.request(input);const read={op:'read' as const,id:input.id};
  b.maintenance(true);await expect(a.service.callExecution(group,bob,read)).rejects.toThrow();b.maintenance(false);
  b.service.setEnabled(group,false);await expect(a.service.callExecution(group,bob,read)).rejects.toThrow();b.service.setEnabled(group,true);
  b.statusFails(1);await expect(a.service.callExecution(group,bob,read)).rejects.toThrow();
  // Nothing was interrupted either, so it does not wait for its requester.
  a.offline();b.slots(9);await settle(b.execution);expect(b.calls.map(job=>job.id)).toEqual([input.id]);
},20000);

it('keeps a cancellation through a longer pause, and through maintenance',async()=>{
  for(const [stop,go] of [[(b:Peer,group:string)=>b.service.setEnabled(group,false),(b:Peer,group:string)=>b.service.setEnabled(group,true)],[(b:Peer)=>b.maintenance(true),(b:Peer)=>b.maintenance(false)]] as const){
    const {a,b,group,alice,bob,input}=await shared(),submit={op:'submit' as const,id:input.id,targetId:input.targetId,text:input.text};
    stop(b,group);await a.service.callExecution(group,bob,{op:'cancel',id:input.id}).catch(()=>{});await settle(b.execution);
    go(b,group);await settle(b.execution);
    await expect(b.execution.receive(group,b.service.member(group,alice),submit)).rejects.toThrow(/cancelled before it arrived/);
  }
},20000);
