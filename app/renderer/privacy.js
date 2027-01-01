"use strict";
const query = new URLSearchParams(location.search);
const portable = query.get("portable"), dataDir = query.get("dataDir");
function renderDetails() {
  const offline = portable === "offline";
  document.getElementById("privacy-release").hidden = offline || portable === "delta";
  const [ai, ...rest] = portable
    ? window.PetPrivacyNotice.portableParagraphs({ dataDir, offline, backupDir: `${dataDir}-backups`, versioned: portable === "versioned" || portable === "delta" })
    : window.PetPrivacyNotice.paragraphs();
  document.getElementById("ai-disclosure").textContent = ai;
  document.getElementById("privacy-details").replaceChildren(...rest.map(text => {
    const p = document.createElement("p");
    p.textContent = text;
    return p;
  }));
}
renderDetails();
window.PetI18n.bindDom(renderDetails, window.privacyApi);
const close = () => window.privacyApi.closePrivacy();
document.getElementById("close").addEventListener("click", close);
window.addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.isComposing) close();
});
