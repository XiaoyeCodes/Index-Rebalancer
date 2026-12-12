import test from 'node:test';
import assert from 'node:assert/strict';
import {githubBackups} from '../../sync/github-backups.js';
const env={GITHUB_BACKUP_TOKEN:'server-secret',GITHUB_BACKUP_REPOSITORY:'owner/private',GITHUB_BACKUP_BRANCH:'investment-backups'};
const id='20261112T064305570Z-00000000-0000-4000-8000-000000000001.json';
const backup={format:'heng-investment-backup',version:1,createdAt:'2026-11-12T06:43:05.570Z',blob:Buffer.alloc(60,42).toString('base64')};
const req=(suffix='',method='GET')=>new Request('https://sync.example/workspace/backups'+suffix,{method});
// Each staged commit has its own tree. A stale parent must not advance the
// branch, even when two devices issue POSTs at the same time.
const dir='investment-backups/';
function github({privateRepo=true,corrupt=false,failPut=false,initial=[],conflict=false,truncated=false}={}) {
  const writes=[],updates=[],trees=new Map(),commits=new Map();
  let head='base';
  trees.set('original',new Map([['README.md','leave intact'],['investment-backups/notes.json','notes'],
    ['other/'+id,'unrelated'],...initial.map(item=>[dir+item,JSON.stringify(backup)])]));
  commits.set(head,{tree:'original'});
  const files=sha=>trees.get(commits.get(sha)?.tree||sha);
  return {writes,updates,active:()=>files(head),fetch:async(url,options)=>{
    assert.equal(options.headers.Authorization,'Bearer server-secret');
    assert.equal(options.redirect,'manual');
    const address=new URL(url),path=decodeURIComponent(address.pathname.split('/owner/private')[1]);
    const body=options.body&&JSON.parse(options.body);
    const branch=env.GITHUB_BACKUP_BRANCH;
    if(!path)return Response.json({private:privateRepo});
    if(path==='/git/ref/heads/'+branch)return Response.json({object:{sha:head}});
    if(path.startsWith('/git/commits/'))return Response.json({tree:{sha:commits.get(path.slice(13)).tree}});
    if(path.startsWith('/git/trees/')) {
      assert.equal(address.searchParams.get('recursive'),'1');
      const ref=path.slice(11);
      return Response.json({truncated,tree:[...files(ref===branch?head:ref).keys()].map(path=>({type:'blob',path,size:200}))});
    }
    if(path==='/git/trees') {
      assert.equal(options.method,'POST');
      if(failPut)return Response.json({},{status:403});
      writes.push(body);
      const copy=new Map(trees.get(body.base_tree));
      for(const change of body.tree) {
        assert.equal(change.type,'blob');
        if (change.sha===null) assert.ok(copy.delete(change.path));
        else copy.set(change.path,change.content);
      }
      const sha='tree-'+trees.size;
      trees.set(sha,copy);return Response.json({sha},{status:201});
    }
    if(path==='/git/commits') {
      assert.equal(options.method,'POST');
      assert.equal(body.parents.length,1);
      assert.ok(trees.has(body.tree));
      const sha='commit-'+commits.size;
      commits.set(sha,body);return Response.json({sha},{status:201});
    }
    if(path==='/git/refs/heads/'+branch) {
      assert.equal(options.method,'PATCH');assert.equal(body.force,false);
      if(conflict||commits.get(body.sha).parents[0]!==head)return Response.json({},{status:422});
      head=body.sha;updates.push(files(head));
      return Response.json({object:{sha:head}});
    }
    if(path.startsWith('/contents/')) {
      const ref=address.searchParams.get('ref');
      const raw=files(ref===branch?head:ref).get(path.slice(10));
      if(raw==null)return Response.json({},{status:404});
      return Response.json(corrupt?{...backup,blob:backup.blob+'AAAA'}:JSON.parse(raw));
    }
    assert.fail('unexpected request '+path);
  }};
}
test('GitHub backups require private storage and only send an encrypted envelope',async()=>{
  const f=github();const result=await githubBackups(req('','POST'),env,{id,backup:{...backup,state:{holdings:{A:10}}}},f.fetch);
  assert.equal(result.status,201);assert.equal(result.data.commit,'commit-1');
  const content=JSON.parse(f.writes[0].tree[0].content);
  assert.deepEqual(content,backup);assert.equal(content.state,undefined);assert.equal(f.writes[0].base_tree,'original');
  const publicRepo=github({privateRepo:false});await assert.rejects(githubBackups(req('','POST'),env,{id,backup},publicRepo.fetch),/私有/);assert.equal(publicRepo.writes.length,0);
});
test('backup list excludes all unrelated repository files and rejects path traversal',async()=>{
  const f=github({initial:[id]}),result=await githubBackups(req(),env,null,f.fetch);
  assert.deepEqual(result.data.files,[{id,size:200}]);
  assert.equal((await githubBackups(req('/unrelated.json'),env,null,f.fetch)).status,400);
  assert.equal((await githubBackups(req('','POST'),env,{id:'../password.json',backup},f.fetch)).status,400);
});
test('backups with encrypted names can be written, listed and read by ID',async()=>{
  const namedId=id.replace(/\.json$/,'.'+'A_'.repeat(80)+'.json');
  const f=github();
  assert.equal((await githubBackups(req('','POST'),env,{id:namedId,backup},f.fetch)).status,201);
  assert.deepEqual((await githubBackups(req(),env,null,f.fetch)).data.files,[{id:namedId,size:200}]);
  assert.deepEqual((await githubBackups(req('/'+namedId),env,null,f.fetch)).data,backup);
});
const sequence=[1,2,3,4,5].map(n=>id.replace('20261112','2026111'+n));
const post=(f,file)=>githubBackups(req('','POST'),env,{id:file,backup},f.fetch);
const listed=async f=>(await githubBackups(req(),env,null,f.fetch)).data.files.map(r=>r.id);
const activeFiles=f=>[...f.active().keys()].filter(path=>path.startsWith(dir+'20')).sort();
test('each save keeps exactly the last two available backups, including named files',async()=>{
  const f=github(), names=sequence.map((v,i)=>i%2?v.replace('.json','.'+'x'.repeat(52)+'.json'):v);
  for(let i=0;i<names.length;i++) {
    await post(f,names[i]);
    const expected=names.slice(0,i+1).slice(-2);
    assert.deepEqual(activeFiles(f),expected.map(v=>dir+v));
    assert.deepEqual(await listed(f),[...expected].reverse());
    for(const file of expected)assert.deepEqual((await githubBackups(req('/'+file),env,null,f.fetch)).data,backup);
    if(i>=2)assert.equal((await githubBackups(req('/'+names[i-2]),env,null,f.fetch)).status,404);
    assert.equal(f.active().get('README.md'),'leave intact');
    assert.equal(f.active().get(dir+'notes.json'),'notes');
    assert.equal(f.active().get('other/'+id),'unrelated');
  }
  assert.equal(f.updates.length,names.length);
  await post(f,names.at(-1));
  assert.equal(f.updates.length,names.length,'retry must not rotate again');
});
test('older installations expose two versions; the next write prunes all obsolete backup paths at once',async()=>{
  const f=github({initial:sequence.slice(0,4).reverse()});
  assert.deepEqual(await listed(f),[sequence[3],sequence[2]]);
  assert.equal((await githubBackups(req('/'+sequence[0]),env,null,f.fetch)).status,404);
  assert.equal(f.updates.length,0);
  await post(f,sequence[4]);
  assert.deepEqual(activeFiles(f),sequence.slice(-2).map(v=>dir+v));
  assert.equal(f.writes[0].tree.filter(r=>r.sha===null).length,3);
  assert.equal(f.updates.length,1);
});
test('failed staging, failed verification, incomplete tree or unresolved conflicts never drop either backup',async()=>{
  for(const options of [{corrupt:true},{failPut:true},{truncated:true},{conflict:true}]) {
    const f=github({initial:sequence.slice(0,2),...options});
    await assert.rejects(post(f,sequence[2]));
    assert.deepEqual(activeFiles(f),sequence.slice(0,2).map(v=>dir+v));
    assert.equal(f.updates.length,0);assert.ok(f.writes.length<=3);
  }
});
test('concurrent backups retry against the winning commit without exposing a third file',async()=>{
  const f=github({initial:sequence.slice(0,2)});
  await Promise.all([post(f,sequence[2]),post(f,sequence[3])]);
  assert.deepEqual(await listed(f),[sequence[3],sequence[2]]);
  assert.equal(f.updates.length,2);assert.ok(f.writes.length>2);
  for(const tree of f.updates)assert.equal([...tree.keys()].filter(p=>p.startsWith(dir+'20')).length,2);
});
test('GitHub write failures or corrupted readback never report a completed backup',async()=>{
  await assert.rejects(githubBackups(req('','POST'),env,{id,backup},github({failPut:true}).fetch),/授权失效/);
  await assert.rejects(githubBackups(req('','POST'),env,{id,backup},github({corrupt:true}).fetch),/回读校验失败/);
  await assert.rejects(githubBackups(req(),{...env,GITHUB_BACKUP_TOKEN:''},null,github().fetch),/尚未配置/);
});
test('GitHub redirects are rejected without forwarding the backup token',async()=>{
  const calls=[];
  const redirected=async(url,options)=>{
    calls.push(url);
    assert.equal(options.redirect,'manual');
    return Response.redirect('https://redirect.example/');
  };
  await assert.rejects(githubBackups(req(),env,null,redirected),/重定向/);
  assert.deepEqual(calls,['https://api.github.com/repos/owner/private']);
});
