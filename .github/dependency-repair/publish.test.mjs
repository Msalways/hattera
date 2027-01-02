import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync, execFileSync } from "node:child_process";

const script = fileURLToPath(new URL("./publish.sh",import.meta.url));
function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(),"repair-publisher-"));
  const src = join(dir,"source"), remote=join(dir,"remote.git"), bin=join(dir,"bin"), result=join(dir,"result");
  mkdirSync(src);mkdirSync(bin);mkdirSync(result);
  const git=(...args)=>execFileSync("git",args,{cwd:src,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  const write=(name,data)=>writeFileSync(join(src,name),data);
  try {
    git("init","-q","-b","main");git("config","user.name","Fixture");git("config","user.email","fixture@example.invalid");
    mkdirSync(join(src,"src"));write("package.json",'{"dependencies":{"demo":"1.0.0"}}\n');write("src/app.ts","export const old = 1;\n");
    git("add",".");git("commit","-qm","base");
    git("switch","-qc","dependabot/npm/demo");write("package.json",'{"dependencies":{"demo":"2.0.0"}}\n');git("add",".");git("commit","-qm","bump");const head=git("rev-parse","HEAD");
    git("switch","-q","main");write("base.txt","base advanced\n");git("add",".");git("commit","-qm","advance base");const base=git("rev-parse","HEAD");
    execFileSync("git",["init","--bare","-q",remote]);git("remote","add","origin",remote);git("push","-q","origin","main","dependabot/npm/demo");
    git("merge","--no-ff","--no-edit",head);const merge=git("rev-parse","HEAD");
    write("src/app.ts","export const old = 2;\n");git("add","src/app.ts");const tree=git("write-tree");
    const meta={state:"open",user:{login:"dependabot[bot]"},head:{repo:{full_name:"owner/repo"},ref:"dependabot/npm/demo",sha:head},base:{repo:{full_name:"owner/repo"},ref:"main",sha:base},mergeable:true,merge_commit_sha:merge};
    writeFileSync(join(dir,"pr.json"),JSON.stringify(meta));writeFileSync(join(result,"review.md"),"Migration review @example\n");
    writeFileSync(join(bin,"gh"),'#!/usr/bin/env bash\nset -eu\ncase "$1 $2" in\n"api repos/owner/repo/pulls/10") cat "$MOCK_PR";;\n"api repos/owner/repo/git/ref/heads/main") printf "%s\\n" "$MOCK_BASE";;\n"pr comment") printf "commented\\n" > "$MOCK_COMMENT";;\n*) exit 99;;\nesac\n',{mode:0o755});
    const env={...process.env,PATH:bin+":"+process.env.PATH,GH_TOKEN:"local-fixture-only",GITHUB_REPOSITORY:"owner/repo",GITHUB_SERVER_URL:"https://github.com",GITHUB_RUN_ID:"1",GITHUB_STEP_SUMMARY:join(dir,"summary.md"),RUNNER_TEMP:dir,PR:"10",BRANCH:"dependabot/npm/demo",BASE:base,HEAD:head,MERGE:merge,KIND:"patch",VERIFIED_TREE:tree,MODEL:"opencode/test",CHECK:"preflight",MOCK_PR:join(dir,"pr.json"),MOCK_BASE:base,MOCK_COMMENT:join(dir,"commented")};
    const publish=(overrides={})=>spawnSync("bash",[script],{cwd:src,env:{...env,...overrides},encoding:"utf8"});
    const remoteRef=ref=>execFileSync("git",["--git-dir",remote,"rev-parse",ref],{encoding:"utf8"}).trim();
    run({publish,git,remoteRef,head,base,tree,dir,env});
  } finally {rmSync(dir,{recursive:true,force:true});}
}
test("publishes verified tree to exact Dependabot head as fast-forward; main unchanged",()=>fixture(({publish,git,remoteRef,head,base,tree,dir})=>{
  const r=publish();assert.equal(r.status,0,r.stderr);
  const newHead=remoteRef("refs/heads/dependabot/npm/demo");
  assert.notEqual(newHead,head);assert.equal(git("rev-parse",newHead+"^1"),head);
  assert.equal(git("rev-parse",newHead+"^{tree}"),tree);
  assert.equal(remoteRef("refs/heads/main"),base);
  assert.equal(existsSync(join(dir,"commented")),true);
}));
test("stale base or verified tree mismatch cannot publish",()=>fixture(({publish,remoteRef,head})=>{
  assert.notEqual(publish({MOCK_BASE:"0".repeat(40)}).status,0);
  assert.notEqual(publish({VERIFIED_TREE:"0".repeat(40)}).status,0);
  assert.equal(remoteRef("refs/heads/dependabot/npm/demo"),head);
}));
test("review-only leaves Dependabot head untouched",()=>fixture(({publish,remoteRef,head,dir})=>{
  const r=publish({KIND:"review"});assert.equal(r.status,0,r.stderr);
  assert.equal(remoteRef("refs/heads/dependabot/npm/demo"),head);
  assert.equal(existsSync(join(dir,"commented")),true);
}));
test("missing credential produces no side effect",()=>fixture(({publish,remoteRef,head,dir})=>{
  assert.equal(publish({GH_TOKEN:""}).status,0);
  assert.equal(remoteRef("refs/heads/dependabot/npm/demo"),head);
  assert.equal(existsSync(join(dir,"commented")),false);
  assert.match(readFileSync(join(dir,"summary.md"),"utf8"),/no publication/);
}));
test("exact head lease refuses a concurrently advanced bot branch",()=>fixture(({publish,git,remoteRef,head})=>{
  const newer=git("commit-tree",git("rev-parse",head+"^{tree}"),"-p",head,"-m","concurrent update");
  git("push","-q","origin",newer+":refs/heads/dependabot/npm/demo");
  const r=publish();
  assert.notEqual(r.status,0);
  assert.equal(remoteRef("refs/heads/dependabot/npm/demo"),newer);
}));
