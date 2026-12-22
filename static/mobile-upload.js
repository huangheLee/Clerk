"use strict";
    const token = location.pathname.split("/").filter(Boolean).pop();
    const CHUNK = 8 * 1024 * 1024;

    function formatSize(bytes) {
      if (bytes >= 1024 * 1024 * 1024) return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
      if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
      if (bytes >= 1024) return (bytes / 1024).toFixed(1) + " KB";
      return bytes + " B";
    }
    const list = document.getElementById("list");
    const fatal = document.getElementById("fatal");
    const rows = new Map();
    let uploading = 0;

    window.addEventListener("beforeunload", event => {
      if (uploading > 0) { event.preventDefault(); event.returnValue = ""; }
    });

    function showFatal(text) {
      fatal.hidden = false;
      fatal.textContent = text;
    }

    function row(name) {
      const item = document.createElement("li");
      const title = document.createElement("div");
      title.className = "name";
      title.textContent = name;
      const state = document.createElement("div");
      state.className = "state";
      const bar = document.createElement("progress");
      bar.max = 1;
      bar.value = 0;
      item.append(title, state, bar);
      list.append(item);
      return {state, bar, item};
    }

    async function upload(file, entry, index) {
      uploading += 1;
      entry.state.className = "state";
      entry.state.textContent = "准备上传…";
      try {
        if (index === undefined) {
          const created = await fetch(`/m/${token}/items`, {
            method: "POST", headers: {"Content-Type": "application/json"},
            body: JSON.stringify({name: file.name, size: file.size}),
          });
          if (!created.ok) throw new Error((await created.json().catch(() => null))?.error || `申报失败（${created.status}）`);
          index = (await created.json()).index;
        }
        let offset = 0;
        while (offset < file.size) {
          const slice = file.slice(offset, offset + CHUNK);
          const response = await fetch(`/m/${token}/files/${index}`, {
            method: "PUT", headers: {"Upload-Offset": String(offset)}, body: slice,
          });
          if (response.status === 409) {
            offset = (await response.json()).offset;
            continue;
          }
          if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || `上传失败（${response.status}）`);
          offset = (await response.json()).offset;
          entry.bar.max = file.size;
          entry.bar.value = offset;
          entry.state.textContent = `上传中 ${Math.floor(offset / file.size * 100)}% · 已上传 ${formatSize(offset)} / 总大小 ${formatSize(file.size)}`;
        }
        entry.state.className = "state done";
        entry.state.textContent = `上传完成 · 总大小 ${formatSize(file.size)}，可回到电脑端开始转录`;
      } catch (error) {
        entry.state.className = "state error";
        entry.state.textContent = error.message || "上传失败，请重试";
        const retry = document.createElement("button");
        retry.className = "retry";
        retry.type = "button";
        retry.textContent = "重试";
        retry.onclick = () => { retry.remove(); upload(file, entry, index); };
        entry.item.append(retry);
      } finally {
        uploading -= 1;
      }
    }

    document.getElementById("file").onchange = event => {
      fatal.hidden = true;
      for (const file of event.target.files) {
        if (!file.size) { showFatal("存在空文件，请重新选择。"); continue; }
        const entry = row(file.name);
        rows.set(file.name, entry);
        upload(file, entry);
      }
      event.target.value = "";
    };
