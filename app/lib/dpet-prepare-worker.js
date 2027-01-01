"use strict";
const fs = require("node:fs"), path = require("node:path");
const { createHash } = require("node:crypto");
const { parentPort, workerData: job } = require("node:worker_threads");
const packs = require("./packs"), dpet = require("./dpet-reader");
const { t, loadSnapshot } = require("./i18n");
loadSnapshot(job.locale);
const identity = file => packs.dpetFileIdentity(file, true);
try {
  if(!job.preview && identity(job.dest)!==job.expectedTargetIdentity)throw Error(t("pack.import.target_changed_after_confirm"));
  // Hash exactly the bytes used by this job's immutable, private snapshot.
  const stat=fs.statSync(job.source);
  if (!stat.isFile()) throw Object.assign(Error(t("pack.import.file_invalid")), { code: "DPET_IMPORT_LIMIT" });
  dpet.assertArchiveBytes(stat.size);
  const bytes=fs.readFileSync(job.source);
  const sha=createHash("sha256").update(bytes).digest("hex");
  if(job.expectedSha && job.expectedSha!==sha) throw Error(t("pack.import.changed"));
  const snapshot=path.join(job.archiveTask,"snapshot");
  fs.writeFileSync(snapshot,bytes,{flag:"wx"});
  const expanded=path.join(job.cacheTask,"expanded");
  dpet.decryptToDir(snapshot,expanded);
  if(job.preview){
    const pack=packs.readPackDir(expanded);
    if(!pack)throw Error(t("pack.import.unusable"));
    parentPort.postMessage({pack:packs.dpetPreviewMetadata(pack),archiveSha256:sha});
  }else{
    const reserved=packs.reserveDpetCacheDir(job.session,attempt=>{
      fs.utimesSync(snapshot,new Date(),new Date(Date.now()+attempt*2000));
      return packs.dpetCacheKey(job.dest,fs.statSync(snapshot));
    });
    const {key,dir:finalCache}=reserved;
    // Main records this exact owned path even if a worker subsequently fails.
    parentPort.postMessage({ownedCache:finalCache});
    if(fs.readdirSync(finalCache).length)throw Error(t("pack.import.cache_conflict"));
    fs.rmdirSync(finalCache);fs.renameSync(expanded,finalCache);
    const pack=packs.readPackDir(finalCache);
    if(!pack)throw Error(t("pack.import.unusable"));
    const targetIdentity=identity(job.dest);
    if(targetIdentity!==job.expectedTargetIdentity)throw Error(t("pack.import.target_changed_after_confirm"));
    if(targetIdentity)fs.copyFileSync(job.dest,path.join(job.archiveTask,"previous"));
    if(identity(job.dest)!==targetIdentity)throw Error(t("pack.import.target_changed_retry"));
    parentPort.postMessage({pack,archiveSha256:sha,key,finalCache,targetIdentity,snapshotIdentity:identity(snapshot)});
  }
}catch(error){
  const failure={message:String(error?.message||error)};
  if(typeof error?.code==="string")failure.code=error.code;
  parentPort.postMessage({error:failure});
}
