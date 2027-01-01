"use strict";
const fs=require("node:fs"),path=require("node:path");
const {Worker}=require("node:worker_threads");
const { t, snapshot } = require("./i18n");
const {sessionCacheDir}=require("./dpet-cache-lifecycle");
const active=new Set();let importing=false,quitInstalled=false;
const canceled=()=>Error(t("pack.import.canceled"));
function withDpetImport(fn){
  if(importing)return Promise.reject(Error(t("pack.import.busy")));
  importing=true;return Promise.resolve().then(fn).finally(()=>{importing=false;});
}
function installQuitGuard(app){
  if(quitInstalled)return;quitInstalled=true;
  app.on("before-quit",event=>{
    if(!active.size)return;
    event.preventDefault();const jobs=[...active];
    jobs.forEach(job=>job.controller.abort());
    void Promise.allSettled(jobs.map(job=>job.done)).then(()=>app.quit());
  });
}
async function cleanExitedTasks(parent){
  // Only the exact protocol-owned hidden jobs of a proven exited PID.
  for(const ent of await fs.promises.readdir(parent,{withFileTypes:true})){
    if(!ent.isDirectory()||!/^\.dpet-job-\d+-[a-zA-Z0-9]+$/.test(ent.name))continue;
    const dir=path.join(parent,ent.name);
    try{
      const stat=await fs.promises.lstat(dir);if(stat.isSymbolicLink())continue;
      const owner=JSON.parse(await fs.promises.readFile(path.join(dir,"owner.json"),"utf8"));
      if(owner.schema!=="dpet-prepare-v1"||owner.dir!==dir||ent.name.split("-")[2]!==String(owner.pid))continue;
      try{process.kill(owner.pid,0);continue;}catch(e){if(e.code!=="ESRCH")continue;}
      await fs.promises.rm(dir,{recursive:true,force:true});
    }catch(e){console.warn("clean DPET job",e.code||e.message);}
  }
}
async function prepare(source,importedDir,cacheDir,options={}){
  const session=sessionCacheDir(cacheDir),controller=new AbortController();
  let resolveDone;const state={controller,done:new Promise(r=>resolveDone=r)};active.add(state);
  const abort=()=>controller.abort();options.signal?.addEventListener("abort",abort,{once:true});
  if(options.signal?.aborted)controller.abort();
  let worker,cacheTask,archiveTask,ownedCache,result,keep=false;
  const cleanup=async()=>{
    for(const dir of [!keep&&ownedCache,cacheTask,archiveTask].filter(Boolean)){
      try{await fs.promises.rm(dir,{recursive:true,force:true});}catch(e){console.warn("clean DPET task",e.code||e.message);}
    }
  };
  try{
    if(controller.signal.aborted)throw canceled();
    await fs.promises.mkdir(importedDir,{recursive:true});
    await cleanExitedTasks(importedDir);
    cacheTask=await fs.promises.mkdtemp(path.join(session,`.dpet-job-${process.pid}-`));
    archiveTask=await fs.promises.mkdtemp(path.join(importedDir,`.dpet-job-${process.pid}-`));
    await fs.promises.writeFile(path.join(archiveTask,"owner.json"),JSON.stringify({schema:"dpet-prepare-v1",pid:process.pid,dir:archiveTask}),{flag:"wx"});
    if(controller.signal.aborted)throw canceled();
    result=await new Promise((resolve,reject)=>{
      let failure,answer;
      worker=new Worker(path.join(__dirname,"dpet-prepare-worker.js"),{workerData:{locale:snapshot(),source,session,cacheTask,archiveTask,dest:options.dest,preview:options.preview,expectedSha:options.expectedSha,expectedTargetIdentity:options.expectedTargetIdentity}});
      const stop=()=>{failure=canceled();void worker.terminate();};
      controller.signal.addEventListener("abort",stop,{once:true});
      worker.on("message",msg=>{
        if(msg?.ownedCache){
          if(path.dirname(msg.ownedCache)!==session){failure=Error(t("pack.import.cache_path_invalid"));void worker.terminate();}
          else ownedCache=msg.ownedCache;
        }else if(msg?.error){
          const detail=typeof msg.error==="string"?{message:msg.error}:msg.error;
          failure=Error(String(detail.message||t("pack.import.prepare_failed")));
          if(typeof detail.code==="string")failure.code=detail.code;
        }
        else if(msg?.pack)answer=msg;
        else {failure=Error(t("pack.import.prepare_result_invalid"));void worker.terminate();}
      });
      worker.on("error",e=>failure=e);
      // Result is not usable until the worker has stopped touching its files.
      worker.on("exit",code=>{
        controller.signal.removeEventListener("abort",stop);worker=null;
        if(failure||controller.signal.aborted||code!==0||!answer)reject(failure||Error(t("pack.import.prepare_incomplete")));else resolve(answer);
      });
      if(controller.signal.aborted)stop();
    });
    if(controller.signal.aborted)throw canceled();
    if(options.preview)return {...result.pack,archiveSha256:result.archiveSha256};
    if(result.targetIdentity!==options.expectedTargetIdentity)throw Error(t("pack.import.target_changed_after_confirm"));
    options.beforeCommit?.();
    if(controller.signal.aborted)throw canceled();
    const packs=require("./packs");
    const pack=packs.commitPreparedDpet({...result,archiveTask,dest:options.dest,session},options);
    keep=true;return pack;
  }finally{
    if(worker)await worker.terminate();
    await cleanup();options.signal?.removeEventListener("abort",abort);active.delete(state);resolveDone();
  }
}
module.exports={prepare,withDpetImport,installQuitGuard};
