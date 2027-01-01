(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PetSceneEnvironment = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  function normalize(raw, asset) {
    if (!raw) return undefined;
    if (raw.kind !== "image-effects") return { video: asset(raw.video), mask: asset(raw.mask) };
    const { t } = typeof module === "object" && module.exports ? require("./i18n") : globalThis.PetI18n;
    if (!Number.isInteger(raw.frames) || raw.frames < 2 || raw.frames > 10000 ||
        !Number.isFinite(raw.fps) || raw.fps <= 0 || raw.fps > 120 ||
        !Array.isArray(raw.strengthPixels) || raw.strengthPixels.length !== 3 ||
        !raw.strengthPixels.every(n => Number.isFinite(n) && n >= 0 && n <= 8)) throw Error(t("pack.wallpaper.environment_invalid"));
    return {kind:raw.kind, mask:asset(raw.mask), frames:raw.frames, fps:raw.fps, strengthPixels:[...raw.strengthPixels]};
  }
  const vertex = `attribute vec2 p; varying vec2 uv;
    void main(){uv=p*.5+.5;gl_Position=vec4(p,0.,1.);}`;
  const fragment = `precision highp float;
    varying vec2 uv; uniform sampler2D image; uniform sampler2D mask;
    uniform vec2 size; uniform vec3 strength; uniform float phase;
    void main(){
      vec3 m=texture2D(mask,uv).rgb;
      float y=1.-uv.y;
      float curtain=sin(phase+y*9.)*m.r*strength.r;
      float leaves=sin(phase*2.+uv.x*37.+y*23.)*m.g*strength.g;
      float shadow=sin(phase+uv.x*11.)*m.b*strength.b;
      vec2 displacement=vec2(curtain+leaves+shadow,leaves*.25+shadow*.15)/size;
      vec3 color=texture2D(image,clamp(uv+displacement,vec2(0.),vec2(1.))).rgb;
      gl_FragColor=vec4(color,max(m.r,max(m.g,m.b)));
    }`;
  function create(canvas) {
    let gl, program, buffer, textures=[], config=null, revision=0, started=null, last=-1, paused=false, pausedAt=null;
    const image = url => new Promise((resolve,reject)=>{const i=new Image();i.onload=()=>resolve(i);i.onerror=()=>reject(Error("Environment image unavailable"));i.src=url;});
    function stop() {
      revision++; config=null; canvas.hidden=true; canvas.dataset.ready="false"; canvas.dataset.frame=""; started=null; last=-1;
      if (gl) { textures.forEach(t=>gl.deleteTexture(t)); textures=[];
        if(program)gl.deleteProgram(program);if(buffer)gl.deleteBuffer(buffer); }
      program=null;buffer=null;
      if (canvas.width) canvas.width = 0;
      if (canvas.height) canvas.height = 0;
    }
    function shader(type, text) {
      const s=gl.createShader(type);gl.shaderSource(s,text);gl.compileShader(s);
      if(!gl.getShaderParameter(s,gl.COMPILE_STATUS)){const error=gl.getShaderInfoLog(s);gl.deleteShader(s);throw Error(error);}
      return s;
    }
    async function load(next, background) {
      stop(); if(next?.kind!=="image-effects")return;
      const ticket=revision;
      try {
        const [source,mask]=await Promise.all([image(background),image(next.mask)]);
        if(ticket!==revision)return;
        gl ||= canvas.getContext("webgl",{alpha:true,premultipliedAlpha:false,preserveDrawingBuffer:true});
        if(!gl)throw Error("WebGL unavailable for environment effects");
        canvas.width=source.naturalWidth;canvas.height=source.naturalHeight;
        gl.viewport(0,0,canvas.width,canvas.height);
        const vs=shader(gl.VERTEX_SHADER,vertex),fs=shader(gl.FRAGMENT_SHADER,fragment);
        program=gl.createProgram();gl.attachShader(program,vs);gl.attachShader(program,fs);gl.linkProgram(program);
        gl.deleteShader(vs);gl.deleteShader(fs);
        if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(program));
        gl.useProgram(program);buffer=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
        gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]),gl.STATIC_DRAW);
        const at=gl.getAttribLocation(program,"p");gl.enableVertexAttribArray(at);gl.vertexAttribPointer(at,2,gl.FLOAT,false,0,0);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,true);
        [source,mask].forEach((i,index)=>{
          const t=gl.createTexture();textures.push(t);gl.activeTexture(gl.TEXTURE0+index);gl.bindTexture(gl.TEXTURE_2D,t);
          gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
          gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,i);
        });
        gl.uniform1i(gl.getUniformLocation(program,"image"),0);gl.uniform1i(gl.getUniformLocation(program,"mask"),1);
        gl.uniform2f(gl.getUniformLocation(program,"size"),canvas.width,canvas.height);
        gl.uniform3fv(gl.getUniformLocation(program,"strength"),next.strengthPixels);
        config=next;canvas.hidden=false;canvas.dataset.error="";canvas.dataset.ready="true";
      } catch(error) {if(ticket===revision){stop();canvas.dataset.error=error.message;}throw error;}
    }
    function tick(now) {
      if(paused||!config)return;
      if(started===null)started=now;
      const frame=Math.floor(Math.max(0,now-started)*config.fps/1000)%config.frames;
      if(frame===last)return;last=frame;
      gl.uniform1f(gl.getUniformLocation(program,"phase"),2*Math.PI*frame/config.frames);
      gl.drawArrays(gl.TRIANGLES,0,6);canvas.dataset.frame=String(frame);
    }
    function setPaused(on, now) {
      if(on===paused)return;paused=on;
      if(on)pausedAt=now;
      else {if(started!==null&&pausedAt!==null)started+=Math.max(0,now-pausedAt);pausedAt=null;}
    }
    return {load,tick,setPaused,stop};
  }
  return {normalize,create};
});
