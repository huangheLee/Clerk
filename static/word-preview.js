"use strict";

(() => {
  const selector = ".specialized-words-list .entry-preview";
  const tooltip = document.getElementById("word-preview-tooltip");
  let activePreview = null;

  function decoratePreviews(root) {
    const previews = [];
    if (root instanceof Element && root.matches(selector)) previews.push(root);
    if (root.querySelectorAll) previews.push(...root.querySelectorAll(selector));
    for (const preview of previews) {
      const text = preview.textContent.trim();
      const hasHan = /[\u3400-\u9fff]/.test(text);
      const limit = hasHan ? 4 : 10;
      preview.classList.toggle("preview-latin", !hasHan && /[A-Za-z]/.test(text));
      preview.dataset.fullText = text;
      preview.dataset.previewLimit = String(limit);
      preview.setAttribute("aria-label", text);
      preview.removeAttribute("title");
    }
  }

  function hideTooltip() {
    activePreview = null;
    tooltip.hidden = true;
    tooltip.textContent = "";
  }

  function showTooltip(preview) {
    const text = preview.dataset.fullText || preview.textContent.trim();
    const length = [...text].length;
    const limit = Number(preview.dataset.previewLimit || 4);
    if (length <= limit) return;
    if (activePreview === preview) return;
    hideTooltip();
    activePreview = preview;
    tooltip.textContent = text;
    tooltip.hidden = false;
    const rect = preview.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - tooltip.offsetWidth - margin));
    let top = rect.top - tooltip.offsetHeight - 6;
    if (top < margin) top = rect.bottom + 6;
    top = Math.max(margin, Math.min(top, window.innerHeight - tooltip.offsetHeight - margin));
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  }

  document.addEventListener("pointerover", event => {
    const preview = event.target.closest?.(selector);
    if (preview) showTooltip(preview);
  });
  document.addEventListener("pointerout", event => {
    if (activePreview && event.target.closest?.(selector) === activePreview &&
        !activePreview.contains(event.relatedTarget)) hideTooltip();
  });
  window.addEventListener("scroll", hideTooltip, true);
  window.addEventListener("resize", hideTooltip);

  decoratePreviews(document);
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === "childList") {
        for (const item of record.addedNodes) if (item instanceof Element) decoratePreviews(item);
        if (activePreview && !activePreview.isConnected) hideTooltip();
      } else if (record.type === "characterData" && record.target.parentElement) {
        decoratePreviews(record.target.parentElement);
      } else if (record.type === "attributes" && record.target.matches(selector)) {
        decoratePreviews(record.target);
      }
    }
  });
  observer.observe(document.body, {subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["title"]});
})();
