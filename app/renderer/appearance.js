"use strict";
// The construction snapshot is available before parsing the body. Subscribe, then
// catch up after navigation (including a recovered renderer with old argv).
(() => {
  const api = window.petApi || window.privacyApi || window.captureNoticeLocale;
  if (!api?.initialAppearance) return;
  const root = document.documentElement;
  let current;
  function apply(value) {
    if (!value || !Number.isSafeInteger(value.revision) || value.revision <= (current?.revision ?? -1)) return;
    const switching = current && (current.dark !== value.dark || current.card !== value.card);
    current = value;
    root.dataset.card = value.card;
    root.dataset.tone = value.dark ? "dark" : "light";
    root.toggleAttribute("data-painted", value.dark || value.card !== value.defaultCard);
    // Hidden pages throttle transitions. Finish only colour changes so a newly
    // revealed page cannot mix old foregrounds with the new background.
    if (switching) {
      for (const animation of document.getAnimations()) {
        if (animation instanceof CSSTransition && /color$/.test(animation.transitionProperty)) animation.finish();
      }
    }
    window.dispatchEvent(new Event("pet-appearance"));
  }
  window.PetAppearance = { current: () => current, apply };
  apply(JSON.parse(decodeURIComponent(api.initialAppearance)));
  api.onAppearanceChanged(apply);
  api.getAppearance().then(apply).catch(() => {});
})();
