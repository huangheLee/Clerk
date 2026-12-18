"use strict";

(() => {
  const selector = ".specialized-words-list .entry-preview";

  function decoratePreviews(root) {
    const previews = [];
    if (root instanceof Element && root.matches(selector)) previews.push(root);
    if (root.querySelectorAll) previews.push(...root.querySelectorAll(selector));
    for (const preview of previews) {
      const text = preview.textContent.trim();
      const hasHan = /[\u3400-\u9fff]/.test(text);
      preview.classList.toggle("preview-latin", !hasHan && /[A-Za-z]/.test(text));
      preview.removeAttribute("title");
      preview.setAttribute("aria-label", text);
    }
  }

  decoratePreviews(document);
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === "childList") {
        for (const item of record.addedNodes) if (item instanceof Element) decoratePreviews(item);
      } else if (record.type === "characterData" && record.target.parentElement) {
        decoratePreviews(record.target.parentElement);
      }
    }
  }).observe(document.body, {subtree: true, childList: true, characterData: true});
})();
