"use strict";

function openAnnotatedReader(url, values, html, items) {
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
    b.onclick = action;
    parent.append(b);
    return b;
  }
  button(nav, "退出阅读", () => dialog.close());
  const names = {highlight:"底色高亮", under:"下划线", strike:"删除线", wave:"波浪线"};
  for (const [kind, label] of Object.entries(names)) {
    const b = button(nav, label, () => {
      active = active === kind ? "" : kind;
      for (const tool of nav.querySelectorAll("[data-kind]")) tool.setAttribute("aria-pressed", tool.dataset.kind === active);
    });
    b.dataset.kind = kind;
    b.setAttribute("aria-pressed", false);
  }
  async function write(method, data) {
    return api(url, {method, headers:{"Content-Type":"application/json"}, body:JSON.stringify(data)});
  }
  async function save(data) {
    try {
      items.push(await write("POST", data));
      retry.hidden = true;
      draw();
    } catch (e) {
      alert(e.message);
      retry.hidden = false;
      retry.onclick = () => save(data);
    }
  }
  const comment = button(nav, "添加评论", () => {
    const note = prompt("对选中文字添加评论");
    if (note?.trim() && anchor) save({...anchor, kind:"comment", note});
  });
  comment.hidden = true;
  const retry = button(nav, "重试保存", () => {});
  retry.hidden = true;
  function selection() {
    const sel = window.getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return;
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
    if (active) save({...anchor, kind:active});
  }
  article.onpointerup = () => setTimeout(selection, 0);
  article.onkeyup = e => { if (e.key === "Shift") selection(); };
  function draw() {
    rail.replaceChildren();
    for (const mark of article.querySelectorAll("[data-reader-mark]")) mark.replaceWith(...mark.childNodes);
    article.normalize();
    const text = article.textContent;
    const anchored = items.map(item => {
      let match = item.before + item.quote + item.after;
      let pos = text.indexOf(match);
      if (Number.isInteger(item.start) && text.startsWith(match, item.start-item.before.length)) pos = item.start;
      else if (pos >= 0 && pos === text.lastIndexOf(match)) pos += item.before.length;
      else {
        pos = text.indexOf(item.quote);
        if (pos !== text.lastIndexOf(item.quote)) pos = -1;
      }
      return {item,pos};
    }).sort((a,b) => a.pos-b.pos);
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
          range.surroundContents(span);
          first ||= span;
        }
      }
      if (!item.mine && item.kind !== "comment") continue;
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
      rail.append(card);
      if (first) card.style.marginTop = Math.max(0,first.getBoundingClientRect().top-card.getBoundingClientRect().top)+"px";
    }
  }
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
  draw();
}
