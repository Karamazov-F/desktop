"use strict";
// Diary book window, approved design 2026-11-19: closed cover A that slides open from the centre,
// then a WebGL page curl between spreads. Typesetting and paging live in diary-layout.js.
(() => {
  const api = window.petApi || {};
  const I18N = window.PetI18n;
  const Layout = window.DiaryLayout;
  const G = Layout.GEOMETRY;
  const HAND = '"LemiShiLang", "LXGW WenKai", "Microsoft YaHei UI", serif';
  const HALF = 265;                     // the book slides right by half a page while the cover opens
  const OPEN = { duration: 500, easing: "cubic-bezier(.4,0,.2,1)", fill: "both" };
  const TEX_DPR = 2;
  const SVG = "http://www.w3.org/2000/svg";
  const winEl = document.getElementById("win");
  const grip = winEl.querySelector(".grip");
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const t = (key, params) => I18N.t(key, params);

  function call(name, ...args) {
    try {
      const fn = api[name];
      return typeof fn === "function" ? Promise.resolve(fn(...args)) : Promise.reject(new Error(name + " unavailable"));
    } catch (error) { return Promise.reject(error); }
  }
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function icon(d) {
    const s = document.createElementNS(SVG, "svg"), p = document.createElementNS(SVG, "path");
    s.setAttribute("viewBox", "0 0 12 12");
    s.setAttribute("aria-hidden", "true");
    p.setAttribute("d", d);
    s.append(p);
    return s;
  }

  // ── Data from main: anything malformed counts as a failed read ──
  const validEntry = e => !!e && typeof e.entry_id === "string" && typeof e.event_date === "string" &&
    typeof e.title === "string" && Array.isArray(e.paragraphs) && e.paragraphs.every(p => typeof p === "string") &&
    typeof e.signature === "string";
  const validCursor = c => c == null || typeof c === "string";
  function checkBatch(reply) {
    if (!reply || reply.ok !== true) throw new Error("diary read failed");
    if (reply.entry != null && !validEntry(reply.entry)) throw new Error("diary entry invalid");
    if (!validCursor(reply.nextCursor) || !validCursor(reply.prevCursor)) throw new Error("diary cursor invalid");
    return reply;
  }

  function day(iso) { const d = new Date(iso + "T12:00:00"); return Number.isNaN(d.getTime()) ? null : d; }
  function longDate(iso) {
    const d = day(iso);
    return d ? I18N.formatDate(d, { year: "numeric", month: "long", day: "numeric" }) + "　" +
      I18N.formatDate(d, { weekday: "long" }) : iso;
  }
  function monthDay(iso) { const d = day(iso); return d ? I18N.formatDate(d, { month: "long", day: "numeric" }) : iso; }

  const measure = document.createElement("canvas").getContext("2d");
  const shifts = new Map();
  function shift(px) {
    if (!shifts.has(px)) shifts.set(px, Layout.shiftFor(measure, HAND, px, G.pitch, G.sink));
    return shifts.get(px);
  }
  function layoutEntry(entry) {
    measure.font = G.fontPx + "px " + HAND;
    return Layout.entryPages(entry, measure);
  }

  // phase: pending (no bootstrap yet) | cover | loading (clicked, book not ready) | empty | error | opening | open
  const state = { phase: "pending", role: null, bookReady: false, closed: false };
  const book = new Layout.DiaryBook({
    read: cursor => call("diaryReadPages", { cursor }).then(checkBatch),
    layout: layoutEntry,
  });

  const fontsReady = (async () => {
    try {
      if (!document.fonts?.load) return;
      await Promise.all([G.fontPx, G.fontPx + 1, G.fontPx + 7, 42].map(px => document.fonts.load(px + "px " + HAND, Layout.REF_GLYPH))
        .concat(document.fonts.load(G.fontPx + 'px "LXGW WenKai"', "—")));
    } catch (_) { /* DOM and measurement fall back to the same stack. */ }
  })();
  const localeReady = call("getLocale").then(snapshot => I18N.loadSnapshot(snapshot)).catch(() => {});

  // Paper grain for curl textures; skipped if the image cannot be read back from a canvas.
  const grain = { img: new Image(), ok: false };
  grain.img.onload = () => {
    try {
      const c = document.createElement("canvas");
      c.width = c.height = 1;
      const g = c.getContext("2d");
      g.drawImage(grain.img, 0, 0);
      g.getImageData(0, 0, 1, 1);
      grain.ok = true;
    } catch (_) { grain.ok = false; }
  };
  grain.img.src = "diary-grain.svg";

  // Every face of the window goes through here, so the dialog's name follows the role and language.
  function show(nodes) {
    winEl.setAttribute("aria-label", state.role ? t("diary.window_title", { role: state.role.name }) : t("diary.cover_title_unknown"));
    winEl.replaceChildren(grip, ...nodes);
  }
  function closeButton() {
    const b = el("button", "close");
    b.type = "button";
    b.setAttribute("aria-label", t("diary.aria_close"));
    b.append(icon("M1 1l10 10M11 1L1 11"));
    b.addEventListener("click", e => { e.stopPropagation(); close(); });
    return b;
  }
  function close() {
    if (state.closed) return;
    state.closed = true;
    book.reset();
    if (curl.active) finishTurn(false);
    call("diaryClose").catch(() => call("windowClose")).catch(() => {});
  }

  // ── Closed book: the cover carries every state that is not the open book ──
  function buildFace(kind) {
    const face = el("div", "face"), msg = el("div", "msg");
    const role = state.role ? state.role.name : "";
    if (kind === "error" || kind === "empty") {
      msg.setAttribute("role", kind === "error" ? "alert" : "status");
      msg.append(el("p", "h", t(kind === "error" ? "diary.open_failed_title" : "diary.empty_title")),
        el("p", "b", kind === "error" ? t("diary.open_failed_body") : t("diary.empty_body", { role })));
    } else msg.append(el("p", "hint", t(kind === "loading" ? "diary.cover_loading" : "diary.cover_hint")));
    // Without a role (bootstrap failed) the title is just 「日记」 (Haku 11-20).
    face.append(el("i", "spine-shade"), el("i", "hinge"),
      el("div", "title", state.role ? t("diary.cover_title", { role }) : t("diary.cover_title_unknown")), el("i", "mark"), msg);
    return face;
  }
  // A long title grows upward from its fixed baseline at 42px (Haku 11-20). Once its top would pass
  // TITLE_SAFE_TOP — the close button's bottom (14 + 32) plus the title's own 32px side margin, which
  // also clears the 24px drag strip — the size steps down until the whole name fits. Never truncated.
  const TITLE_SAFE_TOP = 78, TITLE_PX = 42, TITLE_LINE = 60 / 42;
  function fitTitle(face) {
    const t = face.querySelector(".title");
    if (!t) return;
    const room = face.clientHeight - parseFloat(getComputedStyle(t).bottom) - TITLE_SAFE_TOP;
    for (let px = TITLE_PX; ; px -= px > 12 ? 2 : 1) {
      t.style.fontSize = px === TITLE_PX ? "" : px + "px";
      t.style.lineHeight = px === TITLE_PX ? "" : px * TITLE_LINE + "px";
      if (t.offsetHeight <= room || px <= 1) return;
    }
  }
  // The close button is the cover's sibling, not a child, so no interactive element nests inside role=button.
  function renderClosed() {
    const refocus = !!document.activeElement?.closest?.(".cover");
    const wrap = el("div", "cover"), box = el("div", "closed");
    const live = state.phase === "cover" || state.phase === "loading";
    if (live) {
      box.setAttribute("role", "button");
      box.tabIndex = 0;
      box.setAttribute("aria-label", state.role ? t("diary.aria_open", { role: state.role.name }) : t("diary.aria_open_unknown"));
    }
    box.append(el("div", "thick"), buildFace(state.phase), el("i", "focusring"));
    box.addEventListener("click", requestOpen);
    box.addEventListener("keydown", e => {
      if (e.target === box && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); requestOpen(); }
    });
    const closeEl = closeButton();
    wrap.append(box, closeEl);
    winEl.className = "win is-closed";
    show([wrap]);
    fitTitle(box.querySelector(".face"));
    if (refocus) (live ? box : closeEl).focus();
  }
  function fail(error) {
    if (error) console.warn("diary: open failed", error.message || error);
    if (state.closed || state.phase === "opening" || state.phase === "open") return;
    state.phase = "error";
    renderClosed();
  }

  // ── Open book ──
  const bookEl = el("div", "book");
  const blockEl = el("div", "block");
  const bookClose = closeButton();
  const curlCanvas = el("canvas", "curl");
  curlCanvas.setAttribute("aria-hidden", "true");
  bookEl.append(blockEl, bookClose, curlCanvas);

  function place(node, x) { node.style.left = x + "px"; node.style.top = G.top + "px"; node.style.width = G.textWidth + "px"; }
  function row(cls, text, px) {
    const r = el("div", "row " + cls), span = el("span");
    r.style.fontSize = px + "px";
    r.style.setProperty("--shift", shift(px) + "px");
    if (!text) span.textContent = "​";
    // LemiShiLang draws 「——」 as two short hyphens: dashes fall back to WenKai.
    else for (const part of String(text).split(/(—+)/)) {
      if (part) span.append(/^—+$/.test(part) ? el("span", "dash", part) : document.createTextNode(part));
    }
    r.append(span);
    return r;
  }
  function makePage(side, spec) {
    const page = el("section", "page " + side);
    const x = side === "l" ? G.padLeft : G.padRight;
    const head = el("div", "head");
    head.style.left = x + "px";
    head.style.width = G.textWidth + "px";
    const rules = el("div", "rules");
    place(rules, x);
    rules.style.height = G.rows * G.pitch + "px";
    for (let i = 0; i < G.rows; i++) rules.append(document.createElement("i"));
    page.append(head, rules);
    const rows = el("div", "rows");
    place(rows, x);
    if (spec && spec.kind === "entry") {
      const e = spec.entry, role = state.role ? state.role.name : "";
      head.append(el("span", null, spec.index === 0 ? t("diary.page_eyebrow", { role })
        : t("diary.page_continued", { date: monthDay(e.event_date) })), el("span"));
      if (spec.index === 0) rows.append(row("date", longDate(e.event_date), G.fontPx), row("title", e.title, G.fontPx + 7));
      for (const ln of spec.lines) rows.append(row("body" + (ln.first ? " indent" : "") + (ln.last ? "" : " just"), ln.text, G.fontPx));
      if (spec.sig) rows.append(row("sig", e.signature || t("diary.signature", { role }), G.fontPx + 1));
      if (spec.total > 1) {
        const folio = el("div", "folio", t("diary.folio", { page: spec.index + 1, total: spec.total }));
        folio.style.left = x + "px";
        folio.style.width = G.textWidth + "px";
        page.append(folio);
      }
    }
    page.append(rows);
    return page;
  }
  function corner(side) {
    const dir = side === "next" ? 1 : -1;
    const b = el("button", "corner " + side);
    b.type = "button";
    b.setAttribute("aria-label", t(dir > 0 ? "diary.aria_next" : "diary.aria_prev"));
    if (!book.canTurn(dir)) b.disabled = true;
    b.append(el("span", "ear"), icon(dir > 0 ? "M4 1.5l4.5 4.5L4 10.5" : "M8 1.5L3.5 6 8 10.5"));
    bindCorner(b, dir);
    return b;
  }
  function fillBlock(block, spread, corners) {
    const [l, r] = book.shown(spread);
    const left = makePage("l", l), right = makePage("r", r);
    if (corners) { left.append(corner("prev")); right.append(corner("next")); }
    block.replaceChildren(left, right, el("div", "ribbon"));
  }
  function renderSpread() {
    const active = document.activeElement;
    const focused = active?.classList?.contains("corner") ? (active.classList.contains("next") ? "next" : "prev") : null;
    fillBlock(blockEl, book.spread, true);
    if (focused) {
      (blockEl.querySelector(".corner." + focused + ":not([disabled])") ||
        blockEl.querySelector(".corner:not([disabled])") || bookClose).focus();
    }
  }

  let openAnims = [];
  function requestOpen() {
    if (state.closed || state.phase !== "cover") return;
    if (state.bookReady) { openBook(); return; }
    state.phase = "loading";       // design 05: the hint waits for the book, then it opens
    renderClosed();
  }
  // The cover turns left about the spine while the book slides right by half a page (CSS 3D, no WebGL).
  function openBook(pauseAt) {
    if (state.closed || !state.bookReady || (state.phase !== "cover" && state.phase !== "loading")) return Promise.resolve(false);
    const from = state.phase;
    state.phase = "opening";
    fillBlock(blockEl, book.spread, true);
    const stage = el("div", "stage"), flap = el("div", "flap"), back = el("div", "back");
    back.append(bookEl.cloneNode(true));   // the inside of the cover lands exactly on the left page
    flap.append(buildFace(from), back);
    flap.inert = true;
    stage.append(bookEl, flap);
    winEl.className = "win is-opening";
    show([stage]);
    fitTitle(flap.querySelector(".face"));
    setPass(false);
    openAnims = [
      stage.animate([{ transform: `translateX(${-HALF}px)` }, { transform: "translateX(0)" }], OPEN),
      flap.animate([{ transform: "rotateY(0deg)" }, { transform: "rotateY(-180deg)" }], OPEN),
    ];
    if (pauseAt != null) for (const a of openAnims) { a.pause(); a.currentTime = pauseAt; }
    return Promise.all(openAnims.map(a => a.finished)).then(() => {
      openAnims = [];
      if (state.closed) return false;
      state.phase = "open";
      winEl.className = "win";
      show([bookEl]);
      bookClose.focus();
      initCurl();
      return true;
    }, () => false);
  }

  // ── Page curl (WebGL2 cylindrical strip) ──
  const vs = `#version 300 es
precision highp float;
in vec2 aUV;out vec2 vUV;out float vNZ;out float vHeight;out float vBend;
uniform float uProgress;uniform float uDirection;uniform float uSlope;uniform float uShadow;
void main(){
 // Integrate a developable cylindrical strip. aUV never changes in JS.
 float base=3.14159265*uProgress;
 float wave=(uProgress<=0.||uProgress>=1.)?0.:sin(base);
 float bend=wave*1.45;
 float theta=base+bend*aUV.x;
 float x=bend<.0001?aUV.x*cos(base):(sin(theta)-sin(base))/bend;
 float z=bend<.0001?aUV.x*wave:(cos(base)-cos(theta))/bend;
 float y=1.-2.*aUV.y+wave*uSlope*aUV.x*.18;
 if(uShadow>.5){x+=uDirection*z*.085;y-=z*.07;}
 gl_Position=vec4(uDirection*x,y-z*.055,uShadow>.5?.8:.35-z*.23,1.);
 vUV=aUV;vNZ=cos(theta);vHeight=z;vBend=(uProgress<=0.||uProgress>=1.)?0.:abs(sin(theta));
}`;
  const fs = `#version 300 es
precision highp float;in vec2 vUV;in float vNZ;in float vHeight;in float vBend;
uniform sampler2D uFront;uniform sampler2D uBack;uniform float uDirection;uniform float uShadow;uniform float uProgress;out vec4 color;
void main(){if(uShadow>.5){color=vec4(.18,.13,.07,.16*sin(3.14159265*uProgress));return;}
 bool front=vNZ>=0.;vec2 uv=vUV;uv.x=front?(uDirection>0.?uv.x:1.-uv.x):(uDirection>0.?1.-uv.x:uv.x);
 vec4 ink=front?texture(uFront,uv):texture(uBack,uv);vec4 reverseInk=front?texture(uBack,vec2(1.-uv.x,uv.y)):texture(uFront,vec2(1.-uv.x,uv.y));
 float light=.83+.17*abs(vNZ);float crease=pow(vBend,8.);vec3 paper=ink.rgb*light-vec3(.06)*crease+vec3(.07,.055,.035)*pow(vBend,3.);
 // Opposite-face print only faintly shows through the lifted sheet. The pages lying flat (progress 0)
 // match the DOM pages, which show no print-through: their own mirror image is not their back.
 if(uProgress>0.&&uProgress<1.)paper=mix(paper,paper*reverseInk.rgb,.035);color=vec4(paper,1.);
}`;
  const curl = { gl: null, program: null, buffer: null, indices: null, uniforms: {}, count: 0, ready: false,
    textures: [], painted: [], active: false, busy: false, token: 0, dir: 1, progress: 0, slope: 0, raf: 0,
    target: null, gesture: null, done: null };

  function shader(gl, type, source) {
    const s = gl.createShader(type);
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { gl.deleteShader(s); throw new Error("shader"); }
    return s;
  }
  function initCurl() {
    if (curl.ready || state.closed || state.phase !== "open") return;
    try {
      const gl = curl.gl || curlCanvas.getContext("webgl2", { alpha: true, antialias: true, depth: true, stencil: true });
      if (!gl) throw new Error("WebGL2 unavailable");
      curl.gl = gl;
      const a = shader(gl, gl.VERTEX_SHADER, vs), b = shader(gl, gl.FRAGMENT_SHADER, fs);
      const program = gl.createProgram();
      gl.attachShader(program, a); gl.attachShader(program, b); gl.linkProgram(program);
      gl.deleteShader(a); gl.deleteShader(b);
      curl.program = program;
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error("link");
      gl.useProgram(program);
      const uv = [], ix = [], nx = 100, ny = 30;
      for (let y = 0; y <= ny; y++) for (let x = 0; x <= nx; x++) uv.push(x / nx, y / ny);
      for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
        const i = y * (nx + 1) + x;
        ix.push(i, i + 1, i + nx + 1, i + 1, i + nx + 2, i + nx + 1);
      }
      curl.buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, curl.buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(uv), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(program, "aUV");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      curl.indices = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, curl.indices);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(ix), gl.STATIC_DRAW);
      curl.count = ix.length;
      for (const key of ["Progress", "Direction", "Slope", "Shadow", "Front", "Back"]) curl.uniforms[key] = gl.getUniformLocation(program, "u" + key);
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      curl.ready = true;
    } catch (error) {
      console.warn("diary: page curl off", error.message);   // pages then swap directly, with no notice
      releaseCurl();
    }
  }
  function clearTextures() {
    if (curl.gl) for (const tex of curl.textures) curl.gl.deleteTexture(tex);
    curl.textures = [];
  }
  function releaseCurl() {
    cancelAnimationFrame(curl.raf);
    curl.raf = 0;
    clearTextures();
    const gl = curl.gl;
    if (gl && !gl.isContextLost()) {
      if (curl.buffer) gl.deleteBuffer(curl.buffer);
      if (curl.indices) gl.deleteBuffer(curl.indices);
      if (curl.program) gl.deleteProgram(curl.program);
    }
    curl.program = curl.buffer = curl.indices = null;
    curl.ready = false;
  }

  // Paints one DOM page into a texture: paper, grain, edge shading, rules and every glyph where the DOM put it.
  function paintPage(page) {
    const w = page.offsetWidth, h = page.offsetHeight;
    const c = document.createElement("canvas");
    c.width = Math.round(w * TEX_DPR);
    c.height = Math.round(h * TEX_DPR);
    const g = c.getContext("2d");
    g.scale(TEX_DPR, TEX_DPR);
    const origin = page.getBoundingClientRect();
    g.fillStyle = getComputedStyle(page).backgroundColor;
    g.fillRect(0, 0, w, h);
    if (grain.ok) { g.fillStyle = g.createPattern(grain.img, "repeat"); g.fillRect(0, 0, w, h); }
    // Same stops as .page::before in diary.css.
    const left = page.classList.contains("l");
    const edge = left ? g.createLinearGradient(0, 0, w, 0) : g.createLinearGradient(w, 0, 0, 0);
    edge.addColorStop(0, "rgba(120,90,50,.045)");
    edge.addColorStop(16 / w, "rgba(120,90,50,0)");
    edge.addColorStop((w - 54) / w, "rgba(110,80,40,0)");
    edge.addColorStop((w - 20) / w, "rgba(110,80,40,.055)");
    edge.addColorStop(1, "rgba(88,60,30,.15)");
    g.fillStyle = edge;
    g.fillRect(0, 0, w, h);
    // DOM borders never get thinner than one device pixel, so neither do these.
    const line = Math.max(1, 1 / (window.devicePixelRatio || 1));
    for (const rules of page.querySelectorAll(".rules")) {
      const r = rules.getBoundingClientRect();
      g.fillStyle = getComputedStyle(rules).borderTopColor;
      g.fillRect(r.left - origin.left, r.top - origin.top, r.width, line);
      for (const i of rules.children) {
        const b = i.getBoundingClientRect();
        g.fillStyle = getComputedStyle(i).borderBottomColor;
        g.fillRect(b.left - origin.left, b.bottom - origin.top - line, b.width, line);
      }
    }
    g.textBaseline = "alphabetic";
    const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const host = node.parentElement;
      if (!host || host.closest(".corner")) continue;
      const st = getComputedStyle(host);
      g.font = `${st.fontStyle} ${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
      g.fillStyle = st.color;
      for (const { segment, index } of graphemes.segment(node.data)) {
        if (!segment.trim() || segment === "​") continue;
        range.setStart(node, index);
        range.setEnd(node, index + segment.length);
        const box = range.getBoundingClientRect();
        g.fillText(segment, box.left - origin.left, box.bottom - origin.top - g.measureText(segment).fontBoundingBoxDescent);
      }
    }
    range.detach();
    return c;
  }
  function upload(canvas) {
    const gl = curl.gl, tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }
  // textures: [shown left, shown right, target left, target right]
  function paintTextures(target) {
    const probe = el("div", "block");
    probe.style.visibility = "hidden";
    fillBlock(probe, target, false);
    bookEl.append(probe);
    try {
      curl.painted = [...blockEl.querySelectorAll(":scope > .page"), ...probe.querySelectorAll(":scope > .page")].map(paintPage);
    } finally { probe.remove(); }
    clearTextures();
    curl.textures = curl.painted.map(upload);
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = Math.round(curlCanvas.offsetWidth * dpr), h = Math.round(curlCanvas.offsetHeight * dpr);
    if (curlCanvas.width !== w || curlCanvas.height !== h) { curlCanvas.width = w; curlCanvas.height = h; }
    curl.gl.viewport(0, 0, w, h);
  }

  function drawPage(front, back, d, p, shadow = 0) {
    const gl = curl.gl, u = curl.uniforms;
    gl.uniform1f(u.Progress, p);
    gl.uniform1f(u.Direction, d);
    gl.uniform1f(u.Slope, curl.slope);
    gl.uniform1f(u.Shadow, shadow);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, curl.textures[front]);
    gl.uniform1i(u.Front, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, curl.textures[back]);
    gl.uniform1i(u.Back, 1);
    gl.drawElements(gl.TRIANGLES, curl.count, gl.UNSIGNED_SHORT, 0);
  }
  function draw() {
    if (!curl.ready || !curl.active) return;
    const gl = curl.gl, next = curl.dir === 1;
    gl.depthMask(true); gl.stencilMask(0xff); gl.clearColor(0, 0, 0, 0); gl.clearDepth(1); gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.STENCIL_TEST); gl.depthMask(false);
    if (next) { drawPage(0, 0, -1, 0); drawPage(3, 3, 1, 0); } else { drawPage(2, 2, -1, 0); drawPage(1, 1, 1, 0); }
    // Folded strips overlap in projection: paint the shadow silhouette once per pixel.
    gl.enable(gl.STENCIL_TEST); gl.stencilFunc(gl.EQUAL, 0, 0xff); gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
    if (next) drawPage(1, 2, 1, curl.progress, 1); else drawPage(0, 3, -1, curl.progress, 1);
    gl.disable(gl.STENCIL_TEST);
    // Resolve the visible curved surface by depth, not triangle submission order.
    gl.depthMask(true); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL);
    if (next) drawPage(1, 2, 1, curl.progress); else drawPage(0, 3, -1, curl.progress);
    gl.disable(gl.DEPTH_TEST);
  }

  const canTurnNow = () => state.phase === "open" && !state.closed && !curl.active && !curl.busy;
  // Loads the neighbouring spread; true when a curl is ready to animate.
  async function prepareTurn(dir) {
    if (!canTurnNow() || !book.canTurn(dir)) return false;
    curl.busy = true;
    const token = ++curl.token;
    try {
      const target = await book.target(dir);
      if (token !== curl.token || state.closed || state.phase !== "open") return false;
      if (target == null) { renderSpread(); return false; }   // nothing readable that way: the corner goes away
      if (!curl.ready) { book.commit(target); renderSpread(); return false; }   // no WebGL: swap directly
      // Show the canvas first: a display:none canvas measures 0x0 and would get an empty drawing buffer.
      bookEl.classList.add("is-turning");
      paintTextures(target);
      Object.assign(curl, { target, dir, progress: 0, slope: 0, active: true });
      draw();
      return true;
    } catch (error) {
      console.warn("diary: page read failed", error?.message);
      if (!curl.active) bookEl.classList.remove("is-turning");
      if (!state.closed) renderSpread();
      return false;
    } finally { curl.busy = false; }
  }
  function settle(commit) {
    if (!curl.active) return Promise.resolve(false);
    cancelAnimationFrame(curl.raf);
    const from = curl.progress, to = commit ? 1 : 0, start = performance.now();
    const duration = 360 * Math.max(.25, Math.abs(to - from));
    const done = new Promise(resolve => { curl.done = resolve; });
    const tick = now => {
      if (!curl.active) return;
      const k = Math.min(1, (now - start) / duration);
      curl.progress = from + (to - from) * k * k * (3 - 2 * k);
      draw();
      if (k < 1) curl.raf = requestAnimationFrame(tick);
      else finishTurn(commit);
    };
    curl.raf = requestAnimationFrame(tick);
    return done;
  }
  function finishTurn(commit) {
    cancelAnimationFrame(curl.raf);
    const target = curl.target, done = curl.done;
    Object.assign(curl, { raf: 0, active: false, target: null, progress: 0, slope: 0, gesture: null, done: null });
    bookEl.classList.remove("is-turning");
    clearTextures();
    if (commit && target != null && !state.closed) book.commit(target);
    if (!state.closed) renderSpread();
    if (done) done(!!commit);
  }
  async function turn(dir) {
    if (await prepareTurn(dir)) return settle(true);
    return false;
  }
  function follow(g) {
    curl.progress = g.moved ? Math.min(.99, Math.hypot(g.dx, g.dy) / G.pageWidth) : 0;
    curl.slope = Math.max(-1, Math.min(1, g.dy / 200));
  }
  // Press-and-drag lifts the corner; a click or a drag past a third turns the page.
  function bindCorner(node, dir) {
    node.addEventListener("pointerdown", e => {
      if (e.button !== 0 || node.disabled || !canTurnNow()) return;
      const g = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0, dy: 0, released: false, moved: false };
      curl.gesture = g;
      try { node.setPointerCapture(e.pointerId); } catch (_) { /* capture is a nicety */ }
      prepareTurn(dir).then(ok => {
        if (curl.gesture !== g) return;
        if (!ok) { curl.gesture = null; return; }
        follow(g);
        if (g.released) settle(!g.moved || curl.progress > .32);
        else if (g.moved) draw();
      });
    });
    node.addEventListener("pointermove", e => {
      const g = curl.gesture;
      if (!g || g.id !== e.pointerId) return;
      g.dx = e.clientX - g.x;
      g.dy = e.clientY - g.y;
      g.moved ||= Math.hypot(g.dx, g.dy) > 4;
      if (curl.active && g.moved) { follow(g); draw(); }
    });
    node.addEventListener("pointerup", e => {
      const g = curl.gesture;
      if (!g || g.id !== e.pointerId) return;
      g.released = true;
      if (curl.active) settle(!g.moved || curl.progress > .32);
    });
    node.addEventListener("pointercancel", () => {
      curl.gesture = null;
      if (curl.active) settle(false);
      else curl.token++;
    });
    node.addEventListener("click", e => { if (e.detail === 0) turn(dir); });   // keyboard activation
  }
  function suspend() {
    curl.gesture = null;
    curl.token++;
    if (curl.active) finishTurn(false);
  }

  // ── Click-through: transparent parts of the window let clicks reach the desktop ──
  let passing = false;
  function setPass(pass) {
    if (passing === pass) return;
    passing = pass;
    call("diaryPassThrough", pass).catch(() => {});
  }
  // Hit-tested once per frame at the latest pointer position, never per mouse event.
  let passPoint = null, passFrame = 0;
  function hitPass() {
    passFrame = 0;
    const p = passPoint;
    passPoint = null;
    if (!p || curl.gesture || state.phase === "opening") return;
    const hit = document.elementFromPoint(p.x, p.y);
    setPass(!hit || hit === document.body || hit === document.documentElement || hit === winEl);
  }
  document.addEventListener("pointermove", e => {
    if (curl.gesture || state.phase === "opening") return;
    passPoint = { x: e.clientX, y: e.clientY };
    if (!passFrame) passFrame = requestAnimationFrame(hitPass);
  }, { passive: true });

  // ── Start-up ──
  async function bootstrap() {
    let reply;
    try { [reply] = await Promise.all([call("diaryBootstrap"), fontsReady, localeReady]); }
    catch (error) { fail(error); return; }
    if (state.closed) return;
    if (!reply || reply.ok !== true || typeof reply.role?.id !== "string" || typeof reply.role?.name !== "string") {
      fail(new Error(reply?.error || "bootstrap invalid"));
      return;
    }
    state.role = { id: reply.role.id, name: reply.role.name };
    document.title = t("diary.window_title", { role: state.role.name });
    if (reply.empty === true) { state.phase = "empty"; renderClosed(); return; }
    try { checkBatch(reply); if (!reply.entry) throw new Error("bootstrap without entry"); }
    catch (error) { fail(error); return; }
    state.phase = "cover";
    renderClosed();
    try {
      if (!await book.start(reply)) return;
      state.bookReady = true;
      if (state.phase === "loading") openBook();
    } catch (error) { fail(error); }
  }

  function relabel() {
    if (state.closed) return;
    if (state.role) document.title = t("diary.window_title", { role: state.role.name });
    if (["cover", "loading", "empty", "error"].includes(state.phase)) renderClosed();
    else if (state.phase === "open" && !curl.active) {
      bookClose.setAttribute("aria-label", t("diary.aria_close"));
      renderSpread();
    }
  }

  document.addEventListener("keydown", e => {
    if (e.isComposing || e.keyCode === 229) return;   // let the IME finish first
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (state.phase === "open" && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
      e.preventDefault();
      turn(e.key === "ArrowRight" ? 1 : -1);
    }
  });
  try {
    api.onLanguageChanged?.(snapshot => { I18N.loadSnapshot(snapshot); relabel(); });
    api.onChatCleared?.(close);
    api.onPackChanged?.(close);
  } catch (_) { /* a missing bridge leaves the window inert, never broken */ }
  window.addEventListener("blur", suspend);
  document.addEventListener("visibilitychange", () => { if (document.hidden) suspend(); });
  window.addEventListener("pagehide", () => { suspend(); releaseCurl(); cancelAnimationFrame(passFrame); passFrame = 0; });
  curlCanvas.addEventListener("webglcontextlost", e => { e.preventDefault(); suspend(); releaseCurl(); });
  curlCanvas.addEventListener("webglcontextrestored", () => initCurl());

  const started = bootstrap();

  call("getBootstrap").then(config => {
    if (config?.devHooks !== true || state.closed) return;
    window.__diaryTest = Object.freeze({
      ready: () => started,
      get state() {
        return { phase: state.phase, roleId: state.role?.id, bookReady: state.bookReady, spread: book.spread,
          spreads: book.spreadCount, canPrev: book.canTurn(-1), canNext: book.canTurn(1), turning: curl.active,
          webgl: curl.ready, entries: book.records.map(r => r.entry.event_date), passThrough: passing };
      },
      open: () => { requestOpen(); return state.bookReady ? Promise.all(openAnims.map(a => a.finished)) : Promise.resolve(); },
      openAt: ms => { openBook(ms); return openAnims.length === 2; },
      resumeOpen: () => Promise.all(openAnims.map(a => { a.play(); return a.finished; })).then(() => state.phase),
      turn: dir => turn(dir),
      setProgress: async (p, dir = 1) => {
        if (!curl.active && !await prepareTurn(dir)) return false;
        curl.progress = Math.max(0, Math.min(1, p));
        draw();
        return true;
      },
      release: commit => settle(!!commit),
      textures: () => curl.painted.map(c => c.toDataURL("image/png")),
    });
  }).catch(() => {});
})();
