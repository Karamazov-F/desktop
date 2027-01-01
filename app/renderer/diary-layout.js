// Diary typesetting and paging model (rules from the approved design's engine.js).
// No DOM access: the renderer passes a canvas context, Node tests pass a fake one.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.DiaryLayout = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Fixed book geometry: pagination depends only on these numbers, never on the screen.
  const GEOMETRY = Object.freeze({
    fontPx: 19, pitch: 34, sink: 6, top: 64, bottom: 54,
    pageWidth: 519, padLeft: 46, padRight: 42, textWidth: 431, rows: 19,
  });
  // Full-height reference glyph for baseline and font-load probes, written as a code point to keep UI text out of code.
  const REF_GLYPH = String.fromCharCode(0x56FD);
  const MAX_RECORDS = 8;   // loaded entries kept around the reading position
  const MAX_BATCHES = 64;  // reader batches per entry before giving up on its tail

  const NO_START = /[，。！？；：、）］｝》〉」』】〕〗’”％…—·]/;
  const NO_END = /[（［｛《〈「『【〔‘“]/;
  const PUNCT = /[，。！？；：、）］｝》〉」』】〕〗’”％…—·（［｛《〈「『【〔‘“\s]/g;
  const seg = new Intl.Segmenter("zh", { granularity: "grapheme" });

  // Layout units: a run of ASCII letters/digits stays whole, everything else is one grapheme.
  function tokens(text) {
    const out = [];
    for (const s of seg.segment(text)) {
      const c = s.segment, last = out[out.length - 1];
      if (/^[A-Za-z0-9]$/.test(c) && last && /^[A-Za-z0-9]+$/.test(last)) out[out.length - 1] = last + c;
      else out.push(c);
    }
    return out;
  }
  const trimEnd = arr => { while (arr.length && /^\s$/.test(arr[arr.length - 1])) arr.pop(); return arr; };
  const trimStart = arr => { while (arr.length && /^\s$/.test(arr[0])) arr.shift(); return arr; };

  // Line breaking with forbidden line-start/line-end punctuation and no one-character last line.
  function wrapParagraph(text, ctx, width, indentPx, spacing = 0) {
    const lines = [];
    let pending = [];
    const limit = () => (lines.length === 0 ? width - indentPx : width);
    const measure = arr => ctx.measureText(arr.join("")).width + arr.length * spacing;
    for (const ch of tokens(text)) {
      if (/^\s$/.test(ch) && measure(trimEnd(pending.slice()).concat(ch)) > limit()) continue;
      if (measure(trimEnd(pending.slice()).concat(ch)) > limit()) {
        let split = pending.length;
        while (split > 0 && (NO_START.test((pending.slice(split).join("") + ch)[0]) || NO_END.test(pending[split - 1]))) split--;
        if (split > 0) { lines.push(trimEnd(pending.slice(0, split)).join("")); pending = trimStart(pending.slice(split)); }
      }
      pending.push(ch);
    }
    if (pending.length || !lines.length) lines.push(pending.join(""));
    while (lines.length > 1 && lines[lines.length - 1].replace(PUNCT, "").length < 2) {
      const prev = tokens(lines[lines.length - 2]);
      let k = prev.length - 1;
      while (k > 0 && (NO_START.test(prev[k]) || NO_END.test(prev[k - 1]))) k--;
      if (k <= 1) break;
      lines[lines.length - 1] = prev.slice(k).join("") + lines[lines.length - 1];
      lines[lines.length - 2] = prev.slice(0, k).join("");
    }
    return lines;
  }

  // Two-character first-line indent, no blank line between paragraphs.
  function layoutLines(entry, ctx, width, fontPx, spacing = 0) {
    const paragraphs = entry.paragraphs.flatMap(p => String(p).split(/\r\n|\r|\n/)).filter(p => p.trim());
    const out = [];
    paragraphs.forEach((p, pi) => {
      const ls = wrapParagraph(p, ctx, width, fontPx * 2, spacing);
      ls.forEach((t, li) => out.push({ text: t, para: pi, first: li === 0, last: li === ls.length - 1, count: ls.length }));
    });
    return out;
  }

  // Orphan/widow control; the signature stays on the page of the last body line.
  function paginate(lines, capFirst, capNext, opts = {}) {
    const rules = opts.rules !== false;
    const pages = [];
    let i = 0;
    while (i < lines.length) {
      const cap = pages.length === 0 ? capFirst : capNext;
      let end = Math.min(lines.length, i + cap);
      if (rules && end < lines.length) {
        const a = lines[end - 1], b = lines[end];
        if (a.para === b.para) {
          let rest = 0; for (let k = end; k < lines.length && lines[k].para === a.para; k++) rest++;
          if (rest < 2) end -= (2 - rest);
          let onPage = 0; for (let k = end - 1; k >= i && lines[k].para === a.para; k--) onPage++;
          if (onPage > 0 && onPage < 2 && end - onPage > i) end -= onPage;
        }
      }
      let page = lines.slice(i, end);
      let sig = false;
      if (end >= lines.length) {
        if (page.length + 1 <= cap) sig = true;
        else if (rules) {
          end -= Math.min(2, page.length - 1);
          page = lines.slice(i, end);
        } else {
          pages.push({ lines: page, sig: false }); pages.push({ lines: [], sig: true }); i = end; break;
        }
      }
      pages.push({ lines: page, sig });
      i = end;
    }
    if (!pages.length) pages.push({ lines: [], sig: true });
    return pages;
  }

  // Vertical offset that puts the bottom of 「国」 `sink` px above its ruled line.
  function shiftFor(ctx, family, px, pitch, sink) {
    ctx.font = px + "px " + family;
    const m = ctx.measureText(REF_GLYPH);
    const half = (pitch - (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent)) / 2;
    const glyphBottom = half + m.fontBoundingBoxAscent + m.actualBoundingBoxDescent;
    return Math.round(((pitch - sink) - glyphBottom) * 2) / 2;
  }

  function entryPages(entry, ctx, geo = GEOMETRY) {
    const lines = layoutLines(entry, ctx, geo.textWidth, geo.fontPx, 0);
    const paged = paginate(lines, geo.rows - 2, geo.rows);
    const pages = paged.map((p, index) => ({ kind: "entry", entry, index, total: paged.length, lines: p.lines, sig: p.sig }));
    // Every entry starts on a left page: odd page counts end with a blank page.
    if (pages.length % 2) pages.push({ kind: "blank" });
    return pages;
  }

  /**
   * Loaded entries ordered oldest -> newest, each padded to whole spreads.
   * read(cursor) is the diary IPC; layout(entry) returns that entry's page specs.
   * Edges carry the reader's opaque cursors; a null cursor means nothing readable beyond.
   */
  class DiaryBook {
    constructor({ read, layout }) {
      this.read = read;
      this.layout = layout;
      this.records = [];
      this.spread = 0;
      this.generation = 0;
    }
    get pages() { return this.records.flatMap(r => r.pages); }
    get spreadCount() { return this.pages.length / 2; }
    shown(spread = this.spread) { const p = this.pages; return [p[spread * 2], p[spread * 2 + 1]]; }
    canTurn(dir) {
      if (!this.records.length) return false;
      if (dir < 0) return this.spread > 0 || !!this.records[0].prevCursor;
      return this.spread < this.spreadCount - 1 || !!this.records[this.records.length - 1].nextCursor;
    }
    reset() { this.generation++; this.records = []; this.spread = 0; }

    /** Opens at the newest entry from the bootstrap batch. False when it went stale. */
    async start(first) {
      this.reset();
      const token = this.generation;
      const record = await this.complete(first, token);
      if (!record || token !== this.generation) return false;
      this.records = [record];
      return true;
    }

    // Follows `continued` batches until the entry is whole.
    async complete(first, token) {
      if (!first || !first.entry) return null;
      const entry = { ...first.entry, paragraphs: first.entry.paragraphs.slice() };
      let batch = first;
      for (let n = 1; batch.continued && batch.nextCursor && n < MAX_BATCHES; n++) {
        batch = await this.read(batch.nextCursor);
        if (token !== this.generation) return null;
        if (!batch || !batch.entry || batch.entry.entry_id !== entry.entry_id) throw new Error("diary batch mismatch");
        const more = batch.entry.paragraphs.slice();
        if (batch.resumesParagraph && more.length && entry.paragraphs.length) {
          entry.paragraphs[entry.paragraphs.length - 1] += more.shift();
        }
        entry.paragraphs.push(...more);
      }
      return {
        entry,
        pages: this.layout(entry),
        prevCursor: first.prevCursor || null,
        nextCursor: batch.continued ? null : (batch.nextCursor || null),
      };
    }

    /** Spread index one turn away, loading the neighbouring entry when needed; null at an edge. */
    async target(dir) {
      const token = this.generation;
      if (dir > 0 && this.spread < this.spreadCount - 1) return this.spread + 1;
      if (dir < 0 && this.spread > 0) return this.spread - 1;
      const edge = dir > 0 ? this.records[this.records.length - 1] : this.records[0];
      const cursor = edge && (dir > 0 ? edge.nextCursor : edge.prevCursor);
      if (!cursor) return null;
      const record = await this.complete(await this.read(cursor), token);
      if (token !== this.generation) return null;
      if (!record) {
        if (dir > 0) edge.nextCursor = null; else edge.prevCursor = null;
        return null;
      }
      if (dir > 0) { const at = this.spreadCount; this.records.push(record); return at; }
      this.records.unshift(record);
      this.spread += record.pages.length / 2;
      return this.spread - 1;
    }

    commit(spread) {
      this.spread = spread;
      while (this.records.length > MAX_RECORDS) {
        let first = 0, at = 0;
        for (const r of this.records) { if (this.spread < first + r.pages.length / 2) break; first += r.pages.length / 2; at++; }
        if (at >= this.records.length / 2) this.spread -= this.records.shift().pages.length / 2;
        else this.records.pop();
      }
    }
  }

  return { GEOMETRY, REF_GLYPH, NO_START, NO_END, tokens, wrapParagraph, layoutLines, paginate, shiftFor, entryPages, DiaryBook };
});
