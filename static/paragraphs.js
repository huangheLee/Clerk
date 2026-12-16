"use strict";

// Measure plain prose with the browser's own line breaking at the editor width.
function paragraphBreaks(width, font) {
  const probe = document.createElement("div");
  Object.assign(probe.style, {
    position: "fixed", visibility: "hidden", pointerEvents: "none", top: "0",
    whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: font,
    fontSize: "16px", lineHeight: "28px", width: Math.max(60, width - 12) + "px",
  });
  document.body.append(probe);
  return {
    remove: () => probe.remove(),
    cuts(text) {
      const cuts = [];
      if (text.length * 18 < width && !text.includes("\n")) return cuts;
      let start = 0;
      while (start < text.length) {
        let low = start;
        let high = Math.min(start + 1024, text.length);
        probe.textContent = text.slice(start, high);
        if (probe.offsetHeight <= 84) low = high;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          probe.textContent = text.slice(start, mid);
          if (probe.offsetHeight <= 84) low = mid;
          else high = mid - 1;
        }
        if (low === text.length) break;
        const chunk = text.slice(start, low);
        const boundary = Math.floor(chunk.length / 2);
        let cut = chunk.search(/[。！？.!?…\n][^。！？.!?…\n]*$/u);
        if (cut < boundary) cut = chunk.search(/[\s，、；,;][^\s，、；,;]*$/u);
        let end = cut >= boundary ? start + cut + 1 : low;
        if (/[\uDC00-\uDFFF]/.test(text[end])) end--;
        if (end <= start) end = start + 1;
        cuts.push(end);
        start = end;
      }
      return cuts;
    },
  };
}
