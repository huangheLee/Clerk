"use strict";

function openAnnotatedReader(url, values, html, items, controls) {
  const dialog = document.createElement("dialog");
  dialog.className = "annotated-reader";
  dialog.innerHTML = '<nav></nav><main><h1></h1><article></article><aside></aside></main>';
  document.body.append(dialog);
  const article = dialog.querySelector("article");
  const rail = dialog.querySelector("aside");
  const nav = dialog.querySelector("nav");
  dialog.querySelector("h1").textContent = values.title;
  if (html) article.innerHTML = html;
  else article.textContent = values.body;
  let active = "";
  let anchor;
  function button(parent, label, action) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.title = label;
    b.setAttribute("aria-label", label);
    b.onclick = action;
    parent.append(b);
    return b;
  }
  const colors = {rose:["珊瑚红","#f3c9c9","#bd4852"],gold:["暖黄","#fef3cd","#ac7417"],leaf:["草绿","#cefacd","#338252"],sky:["浅蓝","#cde9fa","#377eab"]};
  let color = "gold";
  button(nav, "退出阅读", () => dialog.close()).textContent = "↩";
  const palette = document.createElement("div");
  palette.className = "reader-palette";
  palette.hidden = true;
  let closeSettings = () => false;
  let releaseControls = () => {};
  if (controls) {
    const panel = document.createElement("section");
    panel.className = "reader-type-panel";
    panel.hidden = true;
    const toggle = button(nav,"阅读排版",() => {
      panel.hidden = !panel.hidden;
      toggle.setAttribute("aria-expanded", String(!panel.hidden));
      if (!panel.hidden) choose(color);
    });
    toggle.textContent = "Aa";
    toggle.className = "reader-type-toggle";
    toggle.setAttribute("aria-expanded","false");
    nav.append(panel);
    closeSettings = () => {
      if (panel.hidden) return false;
      panel.hidden = true;
      toggle.setAttribute("aria-expanded","false");
      return true;
    };
    dialog.addEventListener("pointerdown", e => {
      if (!panel.contains(e.target) && !toggle.contains(e.target)) closeSettings();
    });
    const fields = Array.from(controls.settings.children);
    panel.append(...fields);
    function syncStyle() {
      const style = controls.getStyle();
      dialog.style.setProperty("--reader-width",style.width);
      article.style.fontSize = style.fontSize + "px";
    }
    panel.addEventListener("click",syncStyle);
    panel.addEventListener("input",syncStyle);
    syncStyle();
    const dock = document.createElement("section");
    dock.className = "reader-audio-dock";
    dock.setAttribute("aria-label","领读音频");
    const name = document.createElement("strong");
    const playback = Array.from(controls.audioRow.children).filter(el => el.tagName !== "AUDIO");
    dock.append(name,...playback);
    dialog.append(dock);
    function syncAudio() {
      dock.hidden = controls.audioRow.hidden;
      const label = controls.trackName.textContent.trim();
      name.textContent = label ? "领读音频 · " + label : "领读音频";
    }
    const observer = new MutationObserver(syncAudio);
    observer.observe(controls.audioRow,{attributes:true,attributeFilter:["hidden"]});
    observer.observe(controls.trackName,{childList:true,characterData:true,subtree:true});
    syncAudio();
    const resize = new ResizeObserver(() => {
      for (const card of rail.children) {
        const source = article.querySelector('[data-reader-id="'+CSS.escape(card.dataset.id)+'"]');
        card.style.marginTop = "0px";
        if (source) card.style.marginTop = Math.max(0,source.getBoundingClientRect().top-card.getBoundingClientRect().top)+"px";
      }
    });
    resize.observe(article);
    releaseControls = () => {
      observer.disconnect();
      resize.disconnect();
      controls.settings.append(...fields);
      controls.audioRow.append(...playback);
    };
  }
  const icons = {highlight:"M4 14l9-10 5 5-10 10-4-1z M4 19l-2 2h6",under:"M5 16l5-12 5 12 M7 12h6 M3 20h15",strike:"M5 17l5-13 5 13 M2 11h17",wave:"M5 15l5-12 5 12 M2 20q2-4 4-1t4 0 4 0 4 0",comment:"M3 3h15v12H9l-6 4z M6 7h9 M6 11h6"};
  function icon(b, kind) {
    b.innerHTML = '<svg width="20" height="20" viewBox="0 0 22 22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="'+icons[kind]+'"/></svg>';
  }
  const names = {highlight:"底色高亮", under:"下划线", strike:"删除线", wave:"波浪线"};
  for (const [kind, label] of Object.entries(names)) {
    const b = button(nav, label, () => {
      active = active === kind ? "" : kind;
      for (const tool of nav.querySelectorAll("[data-kind]")) tool.setAttribute("aria-pressed", tool.dataset.kind === active);
    });
    icon(b,kind);
    b.dataset.kind = kind;
    b.setAttribute("aria-pressed", false);
  }
  const picker = button(nav,"选择标记颜色",() => { palette.hidden = !palette.hidden; picker.setAttribute("aria-expanded", !palette.hidden); });
  picker.className = "reader-picker";
  nav.append(palette);
  function choose(key) {
    color = key;
    picker.style.color = colors[key][2];
    picker.textContent = "●";
    for (const b of palette.children) b.setAttribute("aria-pressed", b.dataset.color === key);
    palette.hidden = true;
    picker.setAttribute("aria-expanded", false);
  }
  for (const [key,[name,fill]] of Object.entries(colors)) {
    const b = button(palette,name,() => { choose(key); picker.focus(); });
    b.dataset.color = key;
    b.style.backgroundColor = fill;
    b.textContent = "";
  }
  choose(color);
  async function write(method, data) {
    return api(url, {method, headers:{"Content-Type":"application/json"}, body:JSON.stringify(data)});
  }
  function position(text,item) {
      let match = item.before + item.quote + item.after;
      let pos = text.indexOf(match);
      if (Number.isInteger(item.start) && item.start >= item.before.length && text.startsWith(match, item.start-item.before.length)) pos = item.start;
      else if (pos >= 0 && pos === text.lastIndexOf(match)) pos += item.before.length;
      else {
        pos = text.indexOf(item.quote);
        if (pos !== text.lastIndexOf(item.quote)) pos = -1;
      }
    return pos;
  }
  function changes(text, target, marks) {
    const start = target.start, end = start + target.quote.length;
    const hits = marks.map(item => ({item, left:position(text,item)}))
      .map(hit => ({...hit, right:hit.left + hit.item.quote.length}))
      .filter(hit => hit.left >= 0 && hit.left < end && hit.right > start)
      .sort((a,b) => a.left-b.left);
    const remove = [], add = [];
    function append(left,right,source) {
      if (left >= right || !/[\p{L}\p{N}]/u.test(text.slice(left,right))) return;
      add.push({start:left,quote:text.slice(left,right),before:text.slice(Math.max(0,left-48),left),
        after:text.slice(right,right+48),kind:source.kind,color:source.color});
    }
    // Exclude other readers' marks before deciding whether to recolor or erase.
    function gaps(left, right, covered) {
      const ranges = [];
      let cursor = left;
      for (const hit of covered) {
        if (hit.right <= cursor) continue;
        if (hit.left >= right) break;
        if (cursor < hit.left) ranges.push([cursor,hit.left]);
        cursor = Math.max(cursor,hit.right);
      }
      if (cursor < right) ranges.push([cursor,right]);
      return ranges;
    }
    const editable = gaps(start,end,hits.filter(hit => !hit.item.mine))
      .filter(([left,right]) => /[\p{L}\p{N}]/u.test(text.slice(left,right)));
    if (!editable.length) return {remove,add};
    const owned = hits.filter(hit => hit.item.mine);
    const matching = owned.filter(({item}) =>
      (item.color || (item.kind === "highlight" ? "gold" : "")) === target.color);
    const erase = editable.every(([left,right]) =>
      gaps(left,right,matching).every(([a,b]) => !/[\p{L}\p{N}]/u.test(text.slice(a,b))));
    for (const {item,left,right} of owned) {
      remove.push(item.id);
      append(left,start,item);
      append(end,right,item);
    }
    if (!erase) {
      for (const [left,right] of editable) append(left,right,target);
    }
    return {remove,add};
  }
  const notice = document.createElement("small");
  notice.setAttribute("role","status");
  nav.append(notice);
  let pending = Promise.resolve();
  function save(target) {
    pending = pending.then(async () => {
      for (let attempt=0; attempt<5; attempt++) {
        const marks = items.filter(item => item.kind === target.kind);
        const delta = changes(article.textContent,target,marks);
        const result = await write("POST",{action:"toggle",kind:target.kind,expected:marks.map(i => i.id),...delta});
        items = items.filter(item => item.kind !== target.kind).concat(result.items);
        if (result.conflict) continue;
        notice.textContent = delta.remove.length || delta.add.length ? "" : "这段标记由其他读者添加";
        draw();
        return;
      }
      throw new Error("标记已更新，请重新划选");
    }).catch(async error => {
      notice.textContent = error.message;
      try { items = (await api(url)).items; } catch { /* Next toggle checks the server state. */ }
      draw();
    });
  }
  let composer;
  function closeComposer() {
    composer?.remove();
    composer = null;
    article.focus();
  }
  const comment = button(nav, "添加评论", () => {
    if (composer) { composer.querySelector("textarea").focus(); return; }
    const target = {...anchor};
    composer = document.createElement("section");
    composer.className = "reader-composer";
    composer.innerHTML = '<strong>添加评论</strong><blockquote></blockquote><textarea aria-label="评论内容" maxlength="4000" placeholder="写下你的评论…"></textarea><small role="status"></small><footer></footer>';
    composer.querySelector("blockquote").textContent = target.quote;
    dialog.append(composer);
    composer.style.top = Math.max(64, Math.min(parseFloat(comment.style.top), innerHeight-260))+"px";
    comment.hidden = true;
    const input = composer.querySelector("textarea");
    const footer = composer.querySelector("footer");
    const cancel = button(footer,"取消",closeComposer);
    const publish = button(footer,"发布",async () => {
      publish.disabled = cancel.disabled = input.readOnly = true;
      try {
        items.push(await write("POST",{...target,kind:"comment",note:input.value.trim()}));
        closeComposer();
        draw();
      } catch(e) {
        composer.querySelector("small").textContent = e.message;
        publish.disabled = cancel.disabled = input.readOnly = false;
      }
    });
    publish.disabled = true;
    input.oninput = () => { publish.disabled = !input.value.trim(); };
    input.onkeydown = e => {
      if (!e.isComposing && e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); publish.click(); }
    };
    input.focus();
  });
  icon(comment,"comment");
  article.tabIndex = -1;
  dialog.oncancel = e => {
    if (composer) { e.preventDefault(); if (!composer.querySelector("textarea").readOnly) closeComposer(); }
    else if (closeSettings()) { e.preventDefault(); nav.querySelector(".reader-type-toggle").focus(); }
    else if (!palette.hidden) { e.preventDefault(); choose(color); picker.focus(); }
  };
  comment.hidden = true;
  function wholeWordAnchor(text, start, end) {
    // Keep inline formatting transparent while treating paragraph and line breaks as boundaries.
    let offset = 0;
    let runStart = 0;
    let left = Infinity;
    let right = -1;
    function finishRun() {
      if (runStart < end && offset > start && offset > runStart) {
        const run = text.slice(runStart,offset);
        const words = /[\p{Script=Latin}\p{N}][\p{Script=Latin}\p{M}\p{N}]*(?:['’‐‑-][\p{Script=Latin}\p{N}][\p{Script=Latin}\p{M}\p{N}]*)*|\p{L}\p{M}*/gu;
        let previousEnd = 0;
        for (const word of run.matchAll(words)) {
          const first = word.index;
          const last = first + word[0].length;
          if (runStart + first >= end) break;
          if (runStart + last > start) {
            // Opening brackets and quotes belong to the next word. Other separators follow the previous word.
            const gap = run.slice(previousEnd,first);
            const prefix = previousEnd ? gap.match(/[\p{Ps}\p{Pi}][\p{P}\s]*$/u)?.[0] || "" :
              gap.match(/[\p{P}\s]*$/u)[0];
            const trailing = run.slice(last).match(/^[\p{P}\s]*/u)[0].split(/[\p{Ps}\p{Pi}]/u)[0];
            left = Math.min(left, runStart + first - prefix.length);
            right = Math.max(right, runStart + last + trailing.length);
          }
          previousEnd = last;
        }
      }
      runStart = offset;
    }
    function visit(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        offset += node.length;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const boundary = node.matches("p,div,section,blockquote,pre,h1,h2,h3,h4,h5,h6,li,td,th,br,hr,img");
      if (boundary) finishRun();
      for (const child of node.childNodes) visit(child);
      if (boundary) finishRun();
    }
    visit(article);
    finishRun();
    if (right <= left) return null;
    return {start:left, quote:text.slice(left,right), before:text.slice(Math.max(0,left-48),left),
      after:text.slice(right,right+48)};
  }
  function selection() {
    const sel = window.getSelection();
    if (composer || !sel.rangeCount || sel.isCollapsed) { comment.hidden = true; return; }
    const range = sel.getRangeAt(0);
    if (!article.contains(range.commonAncestorContainer)) return;
    const prefix = range.cloneRange();
    prefix.selectNodeContents(article);
    prefix.setEnd(range.startContainer, range.startOffset);
    const start = prefix.toString().length;
    const quote = range.toString();
    const text = article.textContent;
    anchor = {start, quote, before:text.slice(Math.max(0,start-48),start), after:text.slice(start+quote.length,start+quote.length+48)};
    const rect = range.getBoundingClientRect();
    comment.style.position = "fixed";
    comment.style.left = Math.max(4, Math.min(innerWidth - 100, rect.right)) + "px";
    comment.style.top = Math.min(innerHeight - 40, rect.bottom + 4) + "px";
    comment.hidden = false;
    if (active) {
      const target = wholeWordAnchor(text,start,start+quote.length);
      if (target) save({...target, kind:active,color});
    }
  }
  article.onpointerup = () => setTimeout(selection, 0);
  article.onkeyup = e => { if (e.key === "Shift") selection(); };
  let menu;
  dialog.addEventListener("pointerdown", e => { if (!menu?.contains(e.target)) menu?.remove(); });
  article.onclick = e => {
    if (!getSelection().isCollapsed || composer) return;
    const marks = [];
    for (let el = e.target; el && el !== article; el = el.parentElement) {
      const item = items.find(i => i.id === el.dataset.readerId);
      if (item?.mine && names[item.kind]) marks.push(item);
    }
    const kinds = new Set(marks.map(item => item.kind));
    if (!kinds.size) return;
    menu = document.createElement("div");
    menu.className = "reader-mark-menu";
    dialog.append(menu);
    menu.style.left = Math.min(e.clientX,innerWidth-180)+"px";
    menu.style.top = Math.min(e.clientY,innerHeight-45*kinds.size)+"px";
    for (const kind of kinds) button(menu,"移除"+names[kind],() => {
      menu.remove();
      const ids = new Set(marks.filter(item => item.kind === kind).map(item => item.id));
      pending = pending.then(async () => {
        for (let attempt = 0; attempt < 5; attempt++) {
          const current = items.filter(item => item.kind === kind);
          const remove = current.filter(item => item.mine && ids.has(item.id)).map(item => item.id);
          if (!remove.length) return;
          const result = await write("POST",{action:"toggle",kind,expected:current.map(item => item.id),remove,add:[]});
          items = items.filter(item => item.kind !== kind).concat(result.items);
          draw();
          if (!result.conflict) return;
        }
        throw new Error("标记已更新，请重新点击移除");
      }).catch(error => { notice.textContent = error.message; });
    });
  };
  function draw() {
    rail.replaceChildren();
    for (const mark of article.querySelectorAll("[data-reader-mark]")) mark.replaceWith(...mark.childNodes);
    article.normalize();
    const text = article.textContent;
    const anchored = items.map(item => ({item,pos: position(text,item)})).sort((a,b) => a.pos-b.pos);
    for (const {item,pos} of anchored) {
      let first;
      if (pos >= 0) {
        const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
        const nodes = [];
        let offset = 0;
        while (walker.nextNode()) {
          const n = walker.currentNode;
          if (offset < pos+item.quote.length && offset+n.length > pos) nodes.push([n,Math.max(0,pos-offset),Math.min(n.length,pos+item.quote.length-offset)]);
          offset += n.length;
        }
        for (const [n,start,end] of nodes) {
          const range = document.createRange();
          range.setStart(n,start);
          range.setEnd(n,end);
          const span = document.createElement("span");
          span.dataset.readerMark = item.kind;
          span.dataset.readerId = item.id;
          if (colors[item.color]) {
            if (item.kind === "highlight") span.style.backgroundColor = colors[item.color][1];
            else span.style.textDecorationColor = colors[item.color][2];
          }
          range.surroundContents(span);
          first ||= span;
        }
      }
      if (item.kind !== "comment") continue;
      const card = document.createElement("details");
      card.open = item.kind === "comment" && innerWidth > 780;
      const summary = document.createElement("summary");
      summary.textContent = (first ? "" : "原文已变更 · ") + item.author + " · " + (names[item.kind] || "评论");
      const body = document.createElement("p");
      body.textContent = item.note || item.quote;
      card.append(summary, body);
      if (first) body.onclick = () => first.scrollIntoView({block:"center"});
      if (item.mine) button(card,"删除",async () => {
        try { await write("DELETE",{id:item.id}); items.splice(items.indexOf(item),1); draw(); }
        catch(e) { alert(e.message); }
      });
      card.dataset.id = item.id;
      rail.append(card);
      if (first) card.style.marginTop = Math.max(0,first.getBoundingClientRect().top-card.getBoundingClientRect().top)+"px";
    }
  }
  dialog.onclose = () => { releaseControls(); dialog.remove(); };
  dialog.showModal();
  draw();
}
