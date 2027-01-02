import test from "node:test";
import assert from "node:assert/strict";
import { rankModels } from "./models.mjs";
import { classify, selectChecks, validFiles, validatePR } from "./resolve.mjs";
function model(id, reasoning=false, context=65536, input=0, output=0) {
  return {id,type:"chat",capabilities:{tools:{supported:true},reasoning:{supported:reasoning}},modalities:{input:["text"],output:["text"]},limit:{context,output:8192},cost:{text:{input:{price:input},output:{price:output}}}};
}
const a=model("a",true),b=model("b",false,131072),c=model("c",true,65536,0,1),d=model("d",true,16384);
const catalog={opencode:{models:{a,b,c,d,unknown:{...model("unknown"),cost:{}},cached:{...model("cached"),cost:{text:{input:{price:0,cache:{read:1}},output:{price:0}}}},notool:{...model("notool"),capabilities:{tools:{supported:false}}}}},"opencode-go":{models:{a}}};
test("free-only reasoning-first major routing",()=>assert.deepEqual(rankModels(catalog),["opencode/a","opencode/b"]));
test("fast mode, priority, and explicit free model",()=>{
  assert.deepEqual(rankModels(catalog,{route:"fast"}),["opencode/b","opencode/a"]);
  assert.deepEqual(rankModels(catalog,{priority:["opencode/b"]}),["opencode/b","opencode/a"]);
  assert.deepEqual(rankModels(catalog,{route:"manual",manual:"opencode/c"}),[]);
  assert.deepEqual(rankModels(catalog,{route:"manual",manual:"opencode/a"}),["opencode/a"]);
});
test("no prices or qualifying models means stop",()=>assert.deepEqual(rankModels({}),[]));
test("classify majors and unknown groups conservatively",()=>{
  assert.equal(classify("build(deps): Bump tar from 7.5.22 to 8.2.2"),"major");
  assert.equal(classify("Bump ws from 8.22.0 to 8.23.4"),"minor");
  assert.equal(classify("Bump ws from 8.22.0 to 8.22.4"),"patch");
  assert.equal(classify("Bump the group"),"major");
});
test("select Linux-only failed checks, do not claim Windows failures",()=>{
  assert.equal(selectChecks("success",[]),"preflight");
  assert.equal(selectChecks("failure",[{name:"typecheck + lint",conclusion:"failure"},{name:"vitest (ubuntu-latest, shard 2/8)",conclusion:"failure"}]),"preflight,vitest-2");
  assert.equal(selectChecks("failure",[{name:"vitest (windows-latest, shard 2/8)",conclusion:"failure"}]),null);
});
test("reject repaired source changes, additions, and arbitrary files",()=>{
  assert.equal(validFiles([{filename:"package.json",status:"modified"},{filename:"pnpm-lock.yaml",status:"modified"}]),true);
  assert.equal(validFiles([{filename:"src/index.ts",status:"modified"}]),false);
  assert.equal(validFiles([{filename:"package.json",status:"added"}]),false);
});
test("verify source, actor, exact head and base; reject stale and fork updates",()=>{
  const sha="a".repeat(40),base="b".repeat(40),merge="c".repeat(40);
  const pr={number:242,state:"open",user:{login:"dependabot[bot]"},head:{repo:{full_name:"owner/repo"},ref:"dependabot/npm/tar",sha},base:{repo:{full_name:"owner/repo"},ref:"main",sha:base},mergeable:true,merge_commit_sha:merge};
  const run={head_branch:pr.head.ref,head_sha:sha,pull_requests:[{number:242,head:{sha},base:{sha:base}}]};
  assert.equal(validatePR(pr,"owner/repo","main",run),true);
  assert.equal(validatePR(pr,"owner/repo","main",{...run,head_sha:base}),false);
  assert.equal(validatePR({...pr,user:{login:"someone"}},"owner/repo","main",run),false);
  assert.equal(validatePR({...pr,head:{...pr.head,repo:{full_name:"fork/repo"}}},"owner/repo","main",run),false);
});
