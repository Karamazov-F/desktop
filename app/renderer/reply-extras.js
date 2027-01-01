(function (root) {
  "use strict";
  const { label } = typeof module === "object" && module.exports ? require("../lib/i18n") : root.PetI18n;
  function create({ container, onAnswer, onDismiss, onChange, answerLocalChoice, onLocalNotice, onNeedsModel,
    availability = root.petApi?.getModelAvailability,
    showCard = true, artBounds = root.TarotArtView } = {}) {
    let group = null, used = true;
    const doc = container.ownerDocument || root.document;
    function element(tag, cls, text) {
      const node = doc.createElement(tag);
      node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    }
    function clear() {
      group = null; used = true;
      container.replaceChildren(); container.hidden = true; container.classList.remove("has-active-choices"); onChange?.();
    }
    function invalidate(message) {
      if (message && !message.all && message.id && message.id !== group?.id) return;
      if (!message?.id || message.all) group = null;
      used = true;
      for (const button of container.querySelectorAll(".reply-option")) button.disabled = true;
      container.classList.remove("has-active-choices");
      onChange?.();
    }
    function show(reply = {}, { historical = false } = {}) {
      clear();
      if (reply.error || reply.stale) return;
      const card = showCard ? reply.tarotCard : null;
      if (card && typeof card.id === "string" && /^[a-z]+-[a-z0-9]+$/.test(card.id) && typeof card.name === "string") {
        const figure = element("figure", "daily-card"), flip = element("div", "daily-card-flip");
        figure.classList.toggle("is-history", historical);
        const back = element("div", "daily-card-back", "✦"); back.setAttribute("aria-hidden", "true");
        const face = element("div", "daily-card-face");
        face.classList.toggle("is-reversed", card.reversed === true);
        const crop = artBounds?.[card.id], ns = "http://www.w3.org/2000/svg";
        if (crop && doc.createElementNS) {
          const view = doc.createElementNS(ns, "svg"), image = doc.createElementNS(ns, "image");
          view.setAttribute("viewBox", crop.join(" ")); view.setAttribute("preserveAspectRatio", "xMidYMid meet");
          view.setAttribute("role", "img"); view.setAttribute("aria-label", card.name);
          image.setAttribute("href", `./assets/tarot-rws/${card.id}.jpg`);
          image.setAttribute("width", "640"); image.setAttribute("height", "1104"); view.append(image); face.append(view);
        } else {
          const image = element("img", "daily-card-art"); image.src = `./assets/tarot-rws/${card.id}.jpg`; image.alt = card.name; face.append(image);
        }
        const caption = element("figcaption", "daily-card-caption");
        const orientation = element("span", "daily-card-orientation");
        label(orientation, card.reversed ? "daily.reversed" : "daily.upright");
        caption.append(element("strong", "daily-card-name", card.name), orientation);
        flip.append(back, face); figure.append(flip, caption); container.append(figure);
      }
      if (showCard && typeof reply.dailyReading?.text === "string") {
        container.append(element("div", "daily-reading", reply.dailyReading.text));
      }
      if (!historical && reply.choices?.id && Array.isArray(reply.choices.options) && reply.choices.options.length) {
        group = reply.choices; used = false;
        const head = element("div", "reply-options-head");
        const title = element("span", "reply-options-title"); label(title, "chat.choices.title"); head.append(title);
        if (onDismiss) {
          const close = element("button", "reply-options-close", "×"); close.type = "button";
          label(close, "chat.choices.dismiss", null, "aria-label"); close.addEventListener("click", () => { invalidate(); onDismiss(); }); head.append(close);
        }
        const list = element("div", "reply-options"); list.setAttribute("role", "group"); label(list, "chat.choices.aria", null, "aria-label");
        const shownGroup = group;
        let status, checking = false;
        async function stopDailyTarot(option) {
          const buttons = list.querySelectorAll(".reply-option");
          for (const button of buttons) button.disabled = true;
          let result;
          try { result = await answerLocalChoice({ groupId: shownGroup.id, optionId: option.id }); }
          catch (_) { /* Show the save failure in the invitation. */ }
          if (group !== shownGroup) return;
          if (result?.dailyTarotStopped === true) {
            clear();
            onLocalNotice?.("chat.choices.daily_tarot_stopped");
            return;
          }
          if (used) return;
          for (const button of buttons) button.disabled = false;
          if (!status) {
            status = element("div", "reply-choice-status");
            status.setAttribute("role", "status");
            container.append(status);
          }
          label(status, result?.reason === "stale-choices" || result?.stale
            ? "chat.reply.expired" : "chat.choices.stop_daily_tarot_failed");
          onChange?.();
        }
        for (const option of shownGroup.options) {
          const stopReminder = option?.action === "stop-daily-tarot" && typeof answerLocalChoice === "function";
          if (typeof option?.id !== "string" || typeof option.label !== "string" || (!stopReminder && typeof option.text !== "string")) continue;
          const button = element("button", "reply-option"); button.type = "button";
          const caption = element("span", "reply-option-label", option.label);
          if (stopReminder) label(caption, "chat.choices.stop_daily_tarot");
          button.append(caption, element("span", "reply-option-arrow", "↗"));
          button.addEventListener("click", async event => {
            if (!event.isTrusted || checking || used || button.disabled || group !== shownGroup) return;
            if (stopReminder) { void stopDailyTarot(option); return; }
            if (availability) {
              checking = true;
              try {
                let ready;
                try { ready = await availability() === "ready"; }
                catch { ready = false; }
                if (used || button.disabled || group !== shownGroup) return;
                if (!ready) { onNeedsModel?.(); return; }
                // The model may disappear between preflight and main-process admission.
                const result = await onAnswer?.(option, shownGroup);
                if (used || group !== shownGroup || result?.needsModel || result?.notAccepted) return;
              } finally { checking = false; }
            }
            invalidate(); button.classList.add("selected");
            if (!availability) onAnswer?.(option, shownGroup);
          }); list.append(button);
        }
        if (list.childElementCount) { container.append(head, list); container.classList.add("has-active-choices"); }
        else { group = null; used = true; }
      }
      container.hidden = container.childElementCount === 0;
      onChange?.();
    }
    return { show, clear, invalidate, get active() { return Boolean(group && !used); } };
  }
  function fromRecord(text, card, dailyFormat, { dailyRemark, dailyReading } = {}) {
    if (dailyFormat === 2) {
      if (typeof dailyRemark !== "string" || typeof dailyReading !== "string" || !dailyReading.trim()) {
        return { text, tarotCard: card };
      }
      return { text: dailyRemark, tarotCard: card, dailyReading: { text: dailyReading } };
    }
    let start, readingStart;
    if (dailyFormat === 1) {
      // An optional single-line remark and blank line precede the caption.
      const firstBreak = text.indexOf("\n");
      start = firstBreak >= 0 && text[firstBreak + 1] === "\n" ? firstBreak + 2 : 0;
      const end = start ? text.indexOf("\n", start) : firstBreak;
      if (end <= start) return { text, tarotCard: card };
      readingStart = end + 1;
    } else {
      const line = `${card.name}（${card.reversed ? "逆位" : "正位"}）\n`; // i18n-keep: 旧版聊天记录持久化的中文牌面格式
      const separator = text.indexOf(`\n\n${line}`);
      start = text.startsWith(line) ? 0 : separator >= 0 ? separator + 2 : -1;
      if (start < 0) return { text, tarotCard: card };
      readingStart = start + line.length;
    }
    return { text: text.slice(0, start).trimEnd(), tarotCard: card,
      dailyReading: { text: text.slice(readingStart) } };
  }
  function createToolConfirmation({ container, onAnswer, onChange }) {
    const labels = new Map([
      ["open_diary", "chat.tool.confirm.open_diary"],
      ["request_tarot_reading", "chat.tool.confirm.tarot"],
      ["request_daily_tarot_reading", "chat.tool.confirm.daily_tarot"],
      ["play_action", "chat.tool.confirm.play_action"],
      ["set_pet_rest", "chat.tool.confirm.set_pet_rest"],
      ["pet_move_to", "chat.tool.confirm.pet_move_to"],
      ["move_to_space", "chat.tool.confirm.move_to_space"],
      ["set_pet_nest", "chat.tool.confirm.set_pet_nest"],
      ["remember", "chat.tool.confirm.remember"],
      ["forget", "chat.tool.confirm.forget"],
    ]);
    const doc = container.ownerDocument || root.document;
    let activeId;
    function clear(id) {
      if (!activeId || id !== activeId) return;
      activeId = undefined;
      container.hidden = true;
      container.replaceChildren();
      onChange?.(false);
    }
    function answer(id, approved) {
      if (!id || id !== activeId) return;
      clear(id);
      void Promise.resolve(onAnswer(id, approved)).catch(() => {});
    }
    function update({ id, tool } = {}) {
      if (typeof id !== "string" || !id) return false;
      if (tool === undefined) { clear(id); return false; }
      if (!labels.has(tool) || activeId === id) return false;
      const group = doc.createElement("div");
      group.className = "reply-options";
      group.setAttribute("role", "group");
      label(group, "chat.tool.confirm.group", null, "aria-label");
      for (const [approved, key] of [[true, labels.get(tool)], [false, "chat.tool.confirm.cancel"]]) {
        const button = doc.createElement("button");
        button.type = "button";
        button.className = "reply-option";
        label(button, key);
        button.addEventListener("click", event => { if (event.isTrusted) answer(id, approved); });
        group.append(button);
      }
      container.replaceChildren(group);
      container.hidden = false;
      activeId = id;
      onChange?.(true);
      return true;
    }
    return { update, dismiss: () => answer(activeId, false) };
  }
  const api = { create, fromRecord, createToolConfirmation };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.PetReplyExtras = api;
})(typeof window !== "undefined" ? window : globalThis);
