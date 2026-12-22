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
    fits(text) {
      if (text.length * 18 < width && !text.includes("\n")) return true;
      probe.textContent = text;
      return probe.offsetHeight <= 84;
    },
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

// Keep adjacent translations together when either side needs more than three lines.
function bilingualLayout(items, measure) {
  const runs = [];
  for (const item of items) {
    const han = item.text.match(/\p{Script=Han}/gu)?.length || 0;
    const words = item.text.match(/[a-z]+/gi)?.length || 0;
    const english = han ? item.quoted && words > han : item.quoted || words > 0;
    let run = runs.at(-1);
    if (!run || run.english !== english) {
      run = { english, text: "", parts: [] };
      runs.push(run);
    }
    if (run.text && english) run.text += " ";
    run.parts.push({ ...item, start: run.text.length });
    run.text += item.text;
  }

  function sentenceEnds(text) {
    const last = text.trimEnd().length;
    return Array.from(text.matchAll(/[。！？]|[.!?](?=\s)/gu), (match) => match.index + 1)
      .filter((end) => end < last);
  }

  function midpoint(text) {
    const center = text.length / 2;
    const first = text.length - text.trimStart().length;
    const last = text.trimEnd().length;
    for (const pattern of [/[。！？]|[.!?](?=\s)/gu, /[\s，、,；;]/gu]) {
      let best = 0;
      for (const match of text.matchAll(pattern)) {
        const end = match.index + match[0].length;
        if (end > first && end < last && Math.abs(end - center) < Math.abs(best - center)) best = end;
      }
      if (best && Math.abs(best - center) < center * 0.65) return best;
    }
    let cut = Math.floor(center);
    if (/[\uDC00-\uDFFF]/.test(text[cut])) cut--;
    return cut > first && cut < last ? cut : 0;
  }

  const output = [];
  function pair(left, right) {
    const first = left.run.text.slice(left.start, left.end);
    const second = right.run.text.slice(right.start, right.end);
    if (!measure.fits(first) || !measure.fits(second)) {
      const firstEnds = sentenceEnds(first);
      const secondEnds = sentenceEnds(second);
      const aligned = firstEnds.length && firstEnds.length === secondEnds.length;
      const middle = Math.floor(firstEnds.length / 2);
      const firstCut = aligned ? firstEnds[middle] : midpoint(first);
      const secondCut = aligned ? secondEnds[middle] : midpoint(second);
      if (firstCut && secondCut) {
        const x = left.start + firstCut;
        const y = right.start + secondCut;
        pair({ ...left, end: x }, { ...right, end: y });
        pair({ ...left, start: x }, { ...right, start: y });
        return;
      }
    }
    output.push(left, right);
  }
  const whole = (run) => ({ run, start: 0, end: run.text.length });
  for (let i = 0; i < runs.length; i += 2) {
    const left = runs[i];
    const right = runs[i + 1];
    if (right) pair(whole(left), whole(right));
    else output.push(whole(left));
  }
  return output;
}

function formatBilingual(content, measure) {
  let items = [];
  const output = document.createDocumentFragment();
  function flush() {
    for (const { run, start, end } of bilingualLayout(items, measure)) {
      const line = document.createElement("p");
      for (const part of run.parts) {
        if (part.start >= end || part.start + part.text.length <= start) continue;
        const copy = part.node.cloneNode(true);
        const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
        let offset = part.start;
        while (walker.nextNode()) {
          const node = walker.currentNode;
          const length = node.length;
          node.data = node.data.slice(Math.max(0, start - offset), Math.max(0, end - offset));
          offset += length;
        }
        for (const inline of copy.querySelectorAll("[id], [data-lake-id]")) {
          inline.removeAttribute("id");
          inline.removeAttribute("data-lake-id");
        }
        if (line.hasChildNodes() && run.english) line.append(" ");
        line.append(...copy.childNodes);
      }
      if (run.english) {
        const quote = document.createElement("blockquote");
        quote.append(line);
        output.append(quote);
      } else output.append(line);
    }
    items = [];
  }
  for (const block of Array.from(content.children)) {
    const quoted = block.matches("blockquote, ne-quote");
    const paragraphs = quoted ? Array.from(block.children) : [block];
    if (!paragraphs.length || block.querySelector("img, ne-card") ||
        paragraphs.some((paragraph) => !paragraph.matches("p, ne-p"))) {
      flush();
      output.append(block);
      continue;
    }
    for (const paragraph of paragraphs) {
      // Older drafts can put both languages in a single paragraph with soft breaks.
      for (const br of paragraph.querySelectorAll("br")) {
        const range = paragraph.ownerDocument.createRange();
        range.selectNodeContents(paragraph);
        range.setEndBefore(br);
        const line = range.extractContents();
        if (line.textContent.trim()) items.push({ node: line, text: line.textContent, quoted });
        br.remove();
      }
      if (paragraph.textContent.trim()) items.push({ node: paragraph, text: paragraph.textContent, quoted });
    }
  }
  flush();
  content.replaceChildren(output);
}

function layoutDocumentMarkup(markup, width, font, bilingual) {
  const measure = paragraphBreaks(width - (bilingual ? 48 : 0), font);
  const template = document.createElement("template");
  template.innerHTML = markup;
  let changed = false;
  try {
    // Lake 会把列表项中单独包裹的段落及其两侧换行拆成额外的空项目。
    for (const paragraph of template.content.querySelectorAll("li > p:only-child")) {
      const item = paragraph.parentElement;
      if ([...item.childNodes].some(node => node !== paragraph && node.textContent.trim())) continue;
      item.replaceChildren(...paragraph.childNodes);
      changed = true;
    }
    if (bilingual) {
      formatBilingual(template.content, measure);
      return template.innerHTML;
    }
    for (const paragraph of template.content.querySelectorAll("p, ne-p")) {
      if (paragraph.closest("pre, table, li, ne-table, ne-li") || paragraph.querySelector("img, ne-card")) continue;
      const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      const nodes = [];
      let text = "";
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.nodeType !== Node.TEXT_NODE && node.localName !== "br") continue;
        nodes.push({ node, start: text.length });
        text += node.localName === "br" ? "\n" : node.data;
      }
      // Split from the end so earlier text offsets stay valid across inline formatting.
      for (const cut of measure.cuts(text).reverse()) {
        changed = true;
        while (nodes.at(-1).start >= cut) nodes.pop();
        const { node, start } = nodes.at(-1);
        const range = paragraph.ownerDocument.createRange();
        range.selectNodeContents(paragraph);
        if (node.localName === "br") range.setStartAfter(node);
        else range.setStart(node, cut - start);
        const next = paragraph.cloneNode(false);
        next.removeAttribute("id");
        next.removeAttribute("data-id");
        next.append(range.extractContents());
        paragraph.after(next);
      }
    }
    return changed ? template.innerHTML : markup;
  } finally {
    measure.remove();
  }
}
