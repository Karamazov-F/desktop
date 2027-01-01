"use strict";

function build(raw, allowed) {
  if (!/<<\s*(?:beat\s*>>|cue\s*[:：])/i.test(raw)) return null;
  const parts = [{ text: "", anchors: [] }], actions = [];
  const tags = /<<([\s\S]*?)>>/g;
  let part = parts[0], cursor = 0;
  for (const match of raw.matchAll(tags)) {
    part.text += raw.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    const control = match[1].trim();
    if (/^beat$/i.test(control) && parts.length < 6) {
      part = { text: "", anchors: [] };
      parts.push(part);
    }
    const cue = /^cue\s*[:：]\s*(.+)$/i.exec(control);
    const action = cue && allowed.find(id => id === cue[1].trim());
    if (action && actions.length < 6) {
      const actionRef = actions.length;
      actions.push(action);
      part.anchors.push({ offset: part.text.length, actionRef });
    }
  }
  part.text += raw.slice(cursor).replace(/<<\s*(?:act|emo|expr|cue)\s*[:：][\s\S]*$/i, "");
  const beats = parts.map(({ text, anchors }) => {
    const leading = text.length - text.trimStart().length;
    text = text.trim();
    const actionRefs = [];
    anchors = anchors.flatMap(({ offset, actionRef }) => {
      const index = Math.min(text.length, Math.max(0, offset - leading));
      if (index === 0) { actionRefs.push(actionRef); return []; }
      return [{ offset: index, actionRef }];
    });
    return { text, actionRefs, anchors };
  });
  return beats.some(beat => beat.text) ? { beats, actions } : null;
}

module.exports = { build };
