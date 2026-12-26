const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('static/app.js', 'utf8');
const render = app.slice(app.indexOf('function renderQuickLibrary()'), app.indexOf('// 拍摄/录音：电脑摄像头'));
const load = app.slice(app.indexOf('async function loadQuickLibrary()'), app.indexOf('function renderQuickLibrary()'));
const ready = app.slice(app.indexOf('function mediaReady()'), app.indexOf('function syncModeLock'));

function elt(tag) {
  return {
    tag, children: [], className: '', textContent: '', hidden: false,
    type: '', checked: false, disabled: false,
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    querySelectorAll() { return this.children.flatMap(c => c.children || []).filter(c => c.tag === 'input'); },
    setAttribute() {},
  };
}
function node(tag, className, text) {
  const e = elt(tag);
  e.className = className || '';
  if (text !== undefined) e.textContent = text;
  return e;
}
function setup(files, selected = []) {
  const elements = {'quick-library-list': elt('ul'), 'quick-library-message': elt('p')};
  const state = {synced: 0};
  const ctx = vm.createContext({
    $: id => elements[id],
    node, displaySize: n => `${n}B`,
    quickLibraryFiles: files, quickLibrarySelected: new Set(selected), quickLibraryLoad: 0,
    quickBusy: false, quickGroupId: 'g', quickGroupsReady: true,
    quickMode: () => 'library', quickScanItems: [], quickLinkCount: 0,
    fileModes: ['upload', 'capture', 'record'], quickItems: [], quickUploads: new Map(),
    syncSubmitState() { state.synced++; },
    api: async () => ({files}),
    encodeURIComponent,
  });
  vm.runInContext(ready, ctx);
  vm.runInContext(render, ctx);
  vm.runInContext(load, ctx);
  return {ctx, elements, state};
}

const audio = {id: 'j-0', job_id: 'j', name: '会议.m4a', type: 'audio', size: 100, url: '/api/jobs/j/files/0'};
const video = {id: 'j-1', job_id: 'j', name: '录像.mp4', type: 'video', size: 200, url: '/api/jobs/j/files/1'};
const doc = {id: 'd', name: '文档', type: 'document', url: '#doc=d'};

test('library mode is ready only when at least one file is selected', () => {
  const {ctx} = setup([audio, video]);
  assert.equal(ctx.mediaReady(), false);
  ctx.quickLibrarySelected.add('j-0');
  assert.equal(ctx.mediaReady(), true);
});

test('rendering lists audio/video rows with checkboxes reflecting selection', () => {
  const {ctx, elements} = setup([audio, video], ['j-1']);
  ctx.renderQuickLibrary();
  const rows = elements['quick-library-list'].children;
  assert.equal(rows.length, 2);
  const boxes = rows.map(row => row.children[0].children[0]);
  assert.equal(boxes[0].tag, 'input');
  assert.equal(boxes[0].checked, false);
  assert.equal(boxes[1].checked, true);
  // 勾选第一行后选中集合更新并触发就绪同步。
  boxes[0].checked = true;
  boxes[0].onchange();
  assert.ok(ctx.quickLibrarySelected.has('j-0'));
  assert.equal(ctx.mediaReady(), true);
});

test('loading keeps only audio/video and prunes selections no longer present', async () => {
  const {ctx, elements} = setup([audio, video, doc], ['j-0', 'gone']);
  await ctx.loadQuickLibrary();
  assert.deepEqual(ctx.quickLibraryFiles.map(f => f.id), ['j-0', 'j-1']);
  assert.ok(ctx.quickLibrarySelected.has('j-0'));
  assert.ok(!ctx.quickLibrarySelected.has('gone'));
  assert.equal(elements['quick-library-list'].children.length, 2);
});

test('loading without a group shows a hint and clears selection', async () => {
  const {ctx, elements} = setup([audio], ['j-0']);
  ctx.quickGroupId = '';
  await ctx.loadQuickLibrary();
  assert.equal(ctx.quickLibraryFiles.length, 0);
  assert.equal(ctx.quickLibrarySelected.size, 0);
  assert.equal(elements['quick-library-message'].hidden, false);
});
