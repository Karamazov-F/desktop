(function (root, select) {
  "use strict";
  if (typeof module === "object" && module.exports) module.exports = select;
  else root.selectReleaseNotes = select;
})(typeof self !== "undefined" ? self : this, function selectReleaseNotes(body, language) {
  if (typeof body !== "string") return "";
  const sections = body.split(/^[ \t]*<!-- lang:(zh|en) -->[ \t]*\r?$/gm);
  if (sections.length === 1) return body;

  const notes = {};
  for (let i = 1; i < sections.length; i += 2) {
    const content = sections[i + 1].trim();
    if (content && !notes[sections[i]]) notes[sections[i]] = content;
  }
  return (Object.hasOwn(notes, language) ? notes[language] : "") || notes.zh || "";
});
