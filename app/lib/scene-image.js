(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.PetSceneImage=api;
})(typeof window!=='undefined'?window:globalThis,function(){
  // Decode off-DOM, then publish the bitmap and its geometry together. Keep
  // one presentation queue, with a small decoded look-ahead cache, instead of
  // keeping a complete scene's decoded images in memory.
  function create({createImage,commit,onError=()=>{}}){
    let wanted=null,loading=false,epoch=0,pending=0;
    const cache=new Map();
    function prepare(source){
      if(cache.has(source)){const row=cache.get(source);cache.delete(source);cache.set(source,row);return row;}
      const image=createImage();image.decoding='async';image.src=source;
      const row={image,ready:image.decode()};cache.set(source,row);
      // Eviction does not cancel a Chromium decode. Count it until it settles,
      // even if a scene change clears the cache in the meantime.
      pending++;
      const settled=()=>{pending--;};
      row.ready.then(settled,settled);
      // A small look-ahead buffer, not a decoded copy of the full role pack.
      while(cache.size>8){const key=[...cache.keys()].find(key=>key!==wanted?.source);cache.delete(key);}
      return row;
    }
    async function consume(){
      if(loading||!wanted)return;
      loading=true;
      const target=wanted,ticket=epoch;
      try{
        const row=prepare(target.source);
        await row.ready;
        let image=row.image;
        if(image.isConnected){image=createImage();image.decoding='async';image.src=target.source;await image.decode();}
        if(ticket===epoch&&wanted?.name===target.name)commit(image,target);
      }catch(error){if(ticket===epoch&&wanted?.name===target.name)onError(error,target);}
      finally{loading=false;if(wanted&&wanted!==target)consume();}
    }
    return {
      request(next){wanted=next;consume();},
      warm(sources){
        // Leave the presentation path free to request the current frame.
        // When behind, do not queue a whole sequence of obsolete images.
        for(const source of sources){
          if(pending>=2)break;
          if(!cache.has(source))prepare(source);
        }
      },
      clear(){epoch++;wanted=null;cache.clear();}
    };
  }
  return {create};
});
