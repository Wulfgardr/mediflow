import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { attribution, collectRecords, mergeHistory, codexBarFallback, lastCompleteDay } from './collect-development-usage.mjs';
const git = (cwd,...args) => execFileSync('git',['-C',cwd,...args], {stdio:'ignore'});
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mf-usage-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const repo=path.join(root,'mediflow');fs.mkdirSync(repo);git(repo,'init');git(repo,'remote','add','origin','https://github.com/Wulfgardr/mediflow.git');git(repo,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-m','fixture');
  const logs=path.join(root,'logs');fs.mkdirSync(logs);
  return {root,repo,logs};
}
test('attribution accepts repository descendants and registered worktrees',t=>{
  const {root,repo}=fixture(t);const nested=path.join(repo,'nested');fs.mkdirSync(nested);
  const wt=path.join(root,'worktree');git(repo,'worktree','add',wt,'-b','fixture');
  const accepts=attribution(repo);git(wt,'remote','remove','origin');
  assert.equal(accepts(wt),true);assert.equal(accepts(nested),true);
});
test('attribution excludes outside paths, misleading prefixes and foreign repositories',t=>{
  const {root,repo}=fixture(t);const accepts=attribution(repo);
  for(const name of ['outside','mediflow-other']){const dir=path.join(root,name);fs.mkdirSync(dir);assert.equal(accepts(dir),false);}
  const foreign=path.join(root,'foreign');fs.mkdirSync(foreign);git(foreign,'init');git(foreign,'remote','add','origin','https://github.com/other/mediflow.git');
  assert.equal(accepts(foreign),false);assert.equal(accepts(root),false);
});
test('deleted checkout requires matching Git session provenance and a directory boundary',t=>{
  const {root,repo}=fixture(t);const accepts=attribution(repo),cwd=path.join(root,'deleted');
  const meta={cwd,git:{repository_url:'git@github.com:Wulfgardr/mediflow_private.git'}};
  assert.equal(accepts(path.join(cwd,'scripts'),meta),true);
  assert.equal(accepts(cwd),false);assert.equal(accepts(cwd+'-other',meta),false);
  assert.equal(accepts(cwd,{...meta,git:{repository_url:'https://github.com/other/mediflow.git'}}),false);
});
async function sample(t) {
  const {repo,logs}=fixture(t);
  const meta={type:'session_meta',payload:{id:'session',cwd:repo,originator:'T3 Code'}};
  const context={type:'turn_context',payload:{cwd:repo,model:'gpt-6.1-sol',effort:'high'}};
  const event=n=>({timestamp:'2026-11-01T12:00:00Z',type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{total_tokens:n,cached_input_tokens:n-10},last_token_usage:{total_tokens:50}}}});
  const rows=[meta,context,event(50),event(50),event(100)];
  for(const file of ['one.jsonl','copy.jsonl'])fs.writeFileSync(path.join(logs,file),rows.map(JSON.stringify).join('\n'));
  const response={type:'assistant',cwd:repo,timestamp:'2026-11-01T12:00:00Z',requestId:'request',message:{id:'response',model:'claude-opus-5-5',usage:{input_tokens:2,output_tokens:3,cache_read_input_tokens:4,cache_creation_input_tokens:5}}};
  fs.writeFileSync(path.join(logs,'claude.jsonl'),[response,response].map(JSON.stringify).join('\n'));
  return (await collectRecords({codex:[logs],claude:[logs]},attribution(repo))).records;
}
test('Codex cumulative events, repeated events and copied T3 sessions count once',async t=>{
  const records=await sample(t);assert.equal(records.filter(r=>r.environment==='codex').reduce((n,r)=>n+r.tokens,0),100);
  assert.equal(records.filter(r=>r.environment==='codex').reduce((n,r)=>n+r.cache,0),90);
});
test('Claude responses deduplicate by response and request; cache creation is included',async t=>{
  const records=await sample(t);assert.deepEqual(records.filter(r=>r.environment==='claude').map(r=>r.tokens),[14]);
});
test('public aggregation strips local identifiers and preserves historical rows without overlap',async t=>{
  const base=JSON.parse(fs.readFileSync(new URL('../docs/data/development-usage-2026-09-27.json',import.meta.url)));
  const records=await sample(t);records.push({...records[0],date:'2026-09-27',tokens:999});
  const result=mergeHistory(base,records,'2026-11-06');
  for(const series of ['history','effort']) assert.deepEqual(result[series].filter(r=>r.date<=base.snapshotDate).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))),[...base[series]].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))));
  assert.equal(result.environments[0].totalTokens-base.environments[0].totalTokens,100);
  assert.doesNotMatch(JSON.stringify(result),/\/Users\/|\.jsonl|"session"|"request"|"response"|cwd|logs/);
});
test('CodexBar fallback verifies source directories and excludes overlapping raw days',()=>{
  const source={path:'/verified',daily:[{date:'2026-11-01',cacheReadTokens:4,modelBreakdowns:[{modelName:'gpt-6.1-sol',totalTokens:10}]}]};
  const report=[{projects:[{sources:[source,{...source,path:'/foreign'}]}]}];
  assert.equal(codexBarFallback(report,[],cwd=>cwd==='/verified').reduce((n,r)=>n+r.tokens,0),10);
  assert.deepEqual(codexBarFallback(report,[{environment:'codex',date:'2026-11-01'}],()=>true),[]);
});
test('a new collection preserves already counted days after a checkout disappears', async t => {
  const base = JSON.parse(fs.readFileSync(new URL('../docs/data/development-usage-2026-09-27.json', import.meta.url)));
  const records = await sample(t);
  const published = mergeHistory(base, records, '2026-11-06');
  const laterRecord = { ...records[0], date: '2026-11-07' };
  const latest = mergeHistory(published, [laterRecord], '2026-11-07');
  for (const series of ['history', 'effort']) {
    assert.deepEqual(latest[series].filter(row => row.date <= published.snapshotDate), published[series]);
  }
  assert.deepEqual(mergeHistory(latest, [laterRecord], '2026-11-07'), latest);
  assert.throws(() => mergeHistory(latest, [], '2026-11-06'), /newer usage snapshot/);
});
test('counts close at the end of the last complete civil day in Rome', () => {
  assert.equal(lastCompleteDay('2026-03-29T21:59:59Z'), '2026-03-28');
  assert.equal(lastCompleteDay('2026-03-29T22:00:00Z'), '2026-03-29');
  assert.equal(lastCompleteDay('2026-11-19T23:00:00Z'), '2026-11-19');
});
test('a foreign checkout nested inside a MediFlow worktree is excluded',t=>{
  const {repo}=fixture(t);const nested=path.join(repo,'vendor','unrelated');fs.mkdirSync(nested,{recursive:true});
  git(nested,'init');git(nested,'remote','add','origin','https://github.com/other/unrelated.git');
  const accepts=attribution(repo);
  assert.equal(accepts(nested),false);assert.equal(accepts(path.join(repo,'vendor')),true);
});
test('a partial copy of a Codex session does not inflate cumulative deltas',async t=>{
  const {repo,logs}=fixture(t);
  const meta={type:'session_meta',payload:{id:'session',cwd:repo}};
  const context={type:'turn_context',payload:{cwd:repo,model:'gpt-6.1-sol',effort:'high'}};
  const event=n=>({timestamp:'2026-11-01T12:00:00Z',type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{total_tokens:n,cached_input_tokens:n-10}}}});
  fs.writeFileSync(path.join(logs,'a-full.jsonl'),[meta,context,event(50),event(100)].map(JSON.stringify).join('\n'));
  fs.writeFileSync(path.join(logs,'b-partial.jsonl'),[meta,context,event(100)].map(JSON.stringify).join('\n'));
  const records=(await collectRecords({codex:[logs]},attribution(repo))).records;
  assert.equal(records.reduce((n,r)=>n+r.tokens,0),100);
  assert.equal(records.reduce((n,r)=>n+r.cache,0),90);
});
test('Codex sessions archived as zstd count once alongside their uncompressed copy',async t=>{
  const {repo,logs}=fixture(t);
  const zlib=await import('node:zlib');
  const event=(n,timestamp)=>({timestamp,type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{total_tokens:n,cached_input_tokens:n-10}}}});
  const session=(id,timestamp,n)=>[{type:'session_meta',payload:{id,cwd:repo}},{type:'turn_context',payload:{cwd:repo,model:'gpt-6.2-sol',effort:'high'}},event(n,timestamp)].map(JSON.stringify).join('\n');
  fs.writeFileSync(path.join(logs,'archived.jsonl.zst'),zlib.zstdCompressSync(session('archived','2026-12-01T12:00:00Z',70)));
  fs.writeFileSync(path.join(logs,'live.jsonl'),session('live','2026-12-02T12:00:00Z',30));
  fs.writeFileSync(path.join(logs,'live-copy.jsonl.zst'),zlib.zstdCompressSync(session('live','2026-12-02T12:00:00Z',30)));
  const records=(await collectRecords({codex:[logs]},attribution(repo))).records;
  assert.deepEqual(records.map(r=>[r.date,r.tokens]).sort(),[['2026-12-01',70],['2026-12-02',30]]);
});
test('a corrupt zstd archive stops the collection instead of undercounting',async t=>{
  const {repo,logs}=fixture(t);
  fs.writeFileSync(path.join(logs,'broken.jsonl.zst'),Buffer.from([0x28,0xb5,0x2f,0xfd,1,2,3]));
  await assert.rejects(collectRecords({codex:[logs]},attribution(repo)));
});
