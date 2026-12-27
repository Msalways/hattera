import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { CollaborationService } from "./collaboration-service.ts";
import { CollaborationExecution, type ExecutionRuntime } from "./collaboration-execution.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { PrivateNetworkBusyError } from "./private-network.ts";
import type { PrivateNetworkState } from "../shared/private-network.ts";
import type { ExecutionJob } from "../shared/collaboration-execution.ts";
import { executionCommand } from "../shared/collaboration-execution.ts";

const cleanup: Array<()=>Promise<void>>=[];
afterEach(async()=>{vi.useRealTimers();await Promise.all(cleanup.splice(0).map(close=>close()));});
async function fixture() {
  const peers=new Map<string,CollaborationService>();
  const create=(name:string,index:number)=>{
    const directory=mkdtempSync(join(tmpdir(),'hattera-execution-test-'));
    const address=`http://100.65.2.${index}`;
    let fingerprint='original', lost=false, dropped=0, busy=0, online=true, hang=false, ready=true, account=true, checkGate:Promise<void>|undefined, admissionGate:Promise<void>|undefined;
    const sent:string[]=[];
    const calls: Array<ExecutionJob & { threadId?: string }>=[], stops:string[]=[];
    const tasks=new Map<string,{busy:boolean;succeeded:boolean;result:string}>();
    const network={async status():Promise<PrivateNetworkState>{return {available:true,enabled:online,state:online?'connected':'disconnected',origin:address,authorizationUrl:null,message:null,peers:[],peerTransport:true};},
      async peer(endpoint:string,body:unknown){
        if(!online)throw new Error('offline');
        if(busy>0){busy--;throw new PrivateNetworkBusyError();}
        if(dropped>0){dropped--;throw new Error('lost request');}
        const peer=peers.get(endpoint);if(!peer)throw new Error('missing peer');
        try{const result=await peer.handlePeer(body);if(lost){lost=false;throw new Error('lost receipt');}return {status:200,body:result};}catch{return {status:403,body:{error:'refused'}};}
      }};
    const service=new CollaborationService({dataDir:directory,network});peers.set(address,service);
    const call=service.callExecution.bind(service);service.callExecution=(groupId,owner,command)=>{if(command.op!=='catalog')sent.push(command.op);return call(groupId,owner,command);};
    const runtime:ExecutionRuntime={
      fingerprint:()=>fingerprint,
      describe:async(_botId,cached)=>{await(cached?admissionGate:checkGate);return {botName:`${name} bot`,account:`${name} account`,driver:index===1?'claudeAgent':'codex',model:'native-model',effort:'high',ready:account&&(cached||ready),fingerprint};},
      prepare:()=>({threadId:randomUUID(),roomThreadId:randomUUID()}),
      start:async job=>{calls.push(job);tasks.set(job.threadId!,{busy:hang,succeeded:!hang,result:`From ${name}`});},
      inspect:job=>({...tasks.get(job.threadId!)??{busy:false,succeeded:false,result:''},waiting:false,usage:{input:10,output:5,tokensReported:true,costUsd:null}}),
      stop:async job=>{stops.push(job.id);const task=tasks.get(job.threadId!);if(task)task.busy=false;},
      publish:()=>{},capacity:()=>true,
    };
    let execution=new CollaborationExecution({dataDir:directory,service,runtime});
    cleanup.push(async()=>{execution.close();service.close();await removeTempDir(directory);});
    return {name,service,get execution(){return execution;},directory,calls,stops,tasks,sent,
      changeConfig(){fingerprint='changed';},loseReply(){lost=true;},busyFor(count:number){busy=count;},hang(){hang=true;},offline(){online=false;},online(){online=true;},loseRequests(count:number){dropped=count;},accountReady(value:boolean){account=value;},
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
  expect(current.kind==='job'&&current.job).toMatchObject({state:'failed',error:expect.stringContaining('no longer ready')});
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
const later=(ms:number)=>vi.setSystemTime(Date.now()+ms);
async function until(check:()=>void){
  const deadline=performance.now()+5000;
  for(;;){try{return check();}catch(error){if(performance.now()>deadline)throw error;}await new Promise(resolve=>setTimeout(resolve,10));}
}
type Peer=Awaited<ReturnType<typeof fixture>>['a'];
async function shared(approval=false){
  holdClock();const all=await fixture(),{a,b,group,alice,bob}=all;
  const targetId=await b.execution.grant({groupId:group,botId:'bot',label:'Work',members:[alice],approval});
  let targets=0;
  for(let i=0;i<200&&!targets;i++){targets=(await a.execution.status(group)).peers.find(peer=>peer.publicKey===bob)?.targets.length??0;await new Promise(resolve=>setTimeout(resolve,10));}
  expect(targets).toBe(1);
  const input={groupId:group,ownerKey:bob,targetId,text:'Do this once',id:randomUUID()};
  const saved=(peer:Peer,box:'incoming'|'outgoing')=>JSON.parse(readFileSync(join(peer.directory,'collaboration/execution.json'),'utf8'))[box].find((job:ExecutionJob)=>job.id===input.id) as ExecutionJob|undefined;
  const sender=()=>saved(a,'outgoing'),owner=()=>saved(b,'incoming');
  /** One background round of the sender, after its wait between tries. */
  const round=async()=>{
    later(61_000);const before=a.sent.length,deadline=performance.now()+5000;
    // A tick passes over a request whose last exchange has not ended yet.
    while(a.sent.length===before&&performance.now()<deadline){await a.execution.reconcile();await new Promise(resolve=>setTimeout(resolve,10));}
    expect(a.sent).toHaveLength(before+1);
  };
  const finish=async()=>{await settle(b.execution);await until(()=>expect(owner()?.state).toBe('succeeded'));await round();await until(()=>expect(sender()?.state).toBe('succeeded'));};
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
  later(2_100);await a.execution.reconcile();await until(()=>expect(a.sent).toEqual(['submit','submit']));
  await new Promise(resolve=>setTimeout(resolve,50));
  later(2_100);await a.execution.reconcile();await new Promise(resolve=>setTimeout(resolve,50));expect(a.sent).toHaveLength(2);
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
  later(61_000);await a.execution.reconcile();await a.execution.request(input);
  expect(a.sent).toEqual(['submit']);
  // A copy still on its way gets the same no, also after new access was given.
  const again=await b.execution.grant({groupId:group,botId:'bot',label:'Work',members:[alice],approval:false});
  await expect(b.execution.receive(group,b.service.member(group,alice),{op:'submit',id:input.id,targetId:again,text:input.text})).rejects.toThrow(/has not granted/);
  expect(owner()).toBeUndefined();
},20000);

it('says why the owner cannot take a request now, and delivers it once they can',async()=>{
  const {a,b,input,sender,owner,round,finish}=await shared();
  b.accountReady(false);
  expect(await a.execution.request(input)).toMatchObject({state:'sending',error:expect.stringContaining('needs setup')});
  await round();await until(()=>expect(a.sent).toHaveLength(2));expect(owner()).toBeUndefined();
  b.accountReady(true);
  await round();await until(()=>expect(sender()?.state).toBe('queued'));expect(sender()?.error).toBeUndefined();
  await finish();expect(b.calls).toHaveLength(1);
},20000);

it('delivers after the sender restarted in between, and runs once when the owner restarted too',async()=>{
  const {a,b,input,sender,owner,round,finish}=await shared();
  a.loseRequests(1);await a.execution.request(input);
  a.restart();expect(sender()?.state).toBe('delivery-unknown');
  a.loseReply();await round();await until(()=>expect(owner()?.state).toBe('queued'));
  await new Promise(resolve=>setTimeout(resolve,50));expect(sender()?.state).toBe('delivery-unknown');
  b.restart();await round();await until(()=>expect(sender()?.state).toBe('queued'));
  await finish();expect(b.calls).toHaveLength(1);
},20000);

it('cancels a request that never arrived, and a late copy of it never starts',async()=>{
  const {a,b,group,alice,input,sender,owner}=await shared();
  a.loseRequests(1);await a.execution.request(input);
  await a.execution.cancel(group,input.id,false);
  expect(sender()?.state).toBe('cancelled');
  await expect(b.execution.receive(group,b.service.member(group,alice),{op:'submit',id:input.id,targetId:input.targetId,text:input.text})).rejects.toThrow(/cancelled/);
  later(61_000);await a.execution.reconcile();await settle(b.execution);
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
  const {a,b,input,sender,owner}=await shared();
  a.loseRequests(1);await a.execution.request(input);
  later(24*60*60_000+1000);await a.execution.reconcile();await new Promise(resolve=>setTimeout(resolve,50));
  expect(a.sent).toEqual(['submit']);expect(owner()).toBeUndefined();
  expect(sender()).toMatchObject({state:'delivery-unknown',error:expect.stringContaining('a day')});
  expect((await a.execution.request(input)).state).toBe('queued');
  await settle(b.execution);expect(b.calls).toHaveLength(1);
},20000);
