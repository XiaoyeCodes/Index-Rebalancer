const namePattern=/^\d{8}T\d{9}Z-[0-9a-f-]{36}(?:\.[A-Za-z0-9_-]{42,160})?\.json$/;
const envelopeValid=value=>value?.format==='heng-investment-backup'&&value.version===1&&typeof value.createdAt==='string'&&Number.isFinite(Date.parse(value.createdAt))&&typeof value.blob==='string'&&value.blob.length>=40&&value.blob.length<=1450000&&/^[A-Za-z0-9+/]+={0,2}$/.test(value.blob);
const directory='investment-backups/';
const limit=2;
export async function githubBackups(req,env,payload,fetcher=fetch) {
  const repo=env.GITHUB_BACKUP_REPOSITORY,branch=env.GITHUB_BACKUP_BRANCH||'codex/investment-backups';
  if(!env.GITHUB_BACKUP_TOKEN||!/^[-\w.]+\/[-\w.]+$/.test(repo||''))throw Error('GitHub备份尚未配置。');
  const api='https://api.github.com/repos/'+repo;
  const headers={Authorization:'Bearer '+env.GITHUB_BACKUP_TOKEN,'User-Agent':'Index-Rebalancer-Backups','X-GitHub-Api-Version':'2022-11-28',Accept:'application/vnd.github+json'};
  async function call(path,options={}) {
    // Workers support manual redirects. Keep the backup token on GitHub's API origin.
    const response=await fetcher(api+path,{...options,headers:{...headers,...options.headers},redirect:'manual',signal:AbortSignal.timeout(20000)});
    if(response.status>=300&&response.status<400)throw Error('GitHub 备份请求遇到重定向，请联系网站维护者。');
    if(!response.ok)throw Object.assign(Error(response.status===401||response.status===403?'GitHub备份授权失效，请联系网站维护者。':'GitHub备份暂时不可用（'+response.status+'）。'),{status:response.status});
    return response;
  }
  // Refuse to store even encrypted investment backups in a public repository.
  if(!(await (await call('')).json()).private)throw Error('备份仓库必须为私有仓库。');
  const suffix=new URL(req.url).pathname.slice('/workspace/backups'.length);
  const file=suffix.startsWith('/')?suffix.slice(1):'';
  if(file&&!namePattern.test(file))return {status:400,data:{detail:'备份编号无效。'}};
  async function read(file,ref) {
    const response=await call('/contents/'+directory+file+'?ref='+encodeURIComponent(ref),{headers:{Accept:'application/vnd.github.raw+json'}});
    const value=await response.json();
    if(!envelopeValid(value))throw Error('GitHub中的备份格式无效。');
    return value;
  }
  async function list(ref) {
    const tree=await (await call('/git/trees/'+encodeURIComponent(ref)+'?recursive=1')).json();
    if(tree.truncated)throw Error('备份目录过大，请联系维护者归档后再恢复。');
    return tree.tree.filter(row=>row.type==='blob'&&row.path.startsWith(directory)&&namePattern.test(row.path.slice(directory.length)))
      .map(row=>({id:row.path.slice(directory.length),size:row.size})).sort((a,b)=>b.id.localeCompare(a.id));
  }
  if(req.method==='GET'&&(file||!suffix)) {
    // Before the first rotation a legacy branch may still contain more files.
    const files=(await list(branch)).slice(0,limit);
    if(!file)return {data:{files}};
    if(!files.some(item=>item.id===file))return {status:404,data:{detail:'此备份已被替换，请刷新备份列表。'}};
    return {data:await read(file,branch)};
  }
  if(req.method!=='POST'||suffix)return {status:405,data:{}};
  const {id,backup}=payload||{};
  if(!namePattern.test(id||'')||!envelopeValid(backup))return {status:400,data:{detail:'备份数据无效或超过容量。'}};
  const {format,version,createdAt,blob}=backup;
  const body=JSON.stringify({format,version,createdAt,blob});
  const ref='heads/'+branch.split('/').map(encodeURIComponent).join('/');
  const write=async(path,value,method='POST')=>(await call(path,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(value)})).json();
  const saved=commit=>({status:201,data:{id,commit,url:'https://github.com/'+repo+'/blob/'+commit+'/'+directory+id}});
  // Stage a single commit against an immutable snapshot. No visible third
  // version and no old file is displaced if staging or readback fails.
  for(let attempt=0;attempt<3;attempt++) {
    const head=(await (await call('/git/ref/'+ref)).json()).object.sha;
    const base=(await (await call('/git/commits/'+head)).json()).tree.sha;
    if(!head||!base)throw Error('无法确认备份分支，未写入备份。');
    const files=await list(base);
    if(files.some(f=>f.id===id)) {
      if(files.slice(0,limit).some(f=>f.id===id)&&JSON.stringify(await read(id,head))===body)return saved(head);
      throw Error('备份编号已使用，请重新备份。');
    }
    const changes=files.slice(limit-1).map(f=>({path:directory+f.id,mode:'100644',type:'blob',sha:null}));
    changes.push({path:directory+id,mode:'100644',type:'blob',content:body});
    const tree=await write('/git/trees',{base_tree:base,tree:changes});
    const commit=await write('/git/commits',{tree:tree.sha,parents:[head],message:'Rotate encrypted investment backups'});
    if(!commit.sha||JSON.stringify(await read(id,commit.sha))!==body)throw Error('GitHub备份回读校验失败，未确认备份成功。');
    try {
      const updated=await write('/git/refs/'+ref,{sha:commit.sha,force:false},'PATCH');
      if(updated.object?.sha!==commit.sha)throw Error('未确认备份分支已更新，请刷新备份列表。');
      return saved(commit.sha);
    } catch (error) {
      // Another device may have advanced the branch. Recompute which file
      // to retain on its new head. Never force an update over another backup.
      if(![409,422].includes(error.status))throw error;
    }
  }
  throw Error('备份分支已变化或无法更新，请刷新列表后重试。');
}
