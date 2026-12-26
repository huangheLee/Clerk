const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('static/workflow.js', 'utf8');
const src = app.slice(app.indexOf('async function loadDocument('), app.indexOf('$("save-document").onclick'));

function setup(current, respond) {
  const calls = [];
  const scheduled = [];
  const messages = [];
  const ctx = vm.createContext({
    navigation: 1,
    current,
    api: async (url) => { calls.push(url); return respond(url); },
    setCurrent(doc) { ctx.current = doc; },
    running() { return ['queued', 'running'].includes(ctx.current?.state); },
    message(_id, text) { messages.push(text); },
    requestReview() {}, refreshVersions() {},
    versionEntries: {delete() {}},
    setTimeout(_fn, ms) { scheduled.push(ms); return 0; },
  });
  vm.runInContext(src, ctx);
  return {ctx, calls, scheduled, messages};
}

test('processing poll fetches lightweight status and keeps the loaded body', async () => {
  const current = {id: 'd', state: 'running', body: '正文', editor_html: '<p>正文</p>', lake: '', task: {operation: 'review'}};
  const {ctx, calls, scheduled} = setup(current, (url) => {
    assert.ok(url.endsWith('?status=1'), url);
    return {id: 'd', state: 'running', title: 't', review: [], progress: {done: 3, total: 5}, task: {operation: 'review'}};
  });
  await ctx.loadDocument('d', 1);
  assert.deepEqual(calls, ['/api/documents/d?status=1']);
  assert.equal(ctx.current.body, '正文');
  assert.equal(ctx.current.editor_html, '<p>正文</p>');
  assert.equal(ctx.current.progress.done, 3);
  assert.deepEqual(scheduled, [2000]);
});

test('when processing finishes it refetches the full document', async () => {
  const current = {id: 'd', state: 'running', body: '旧', editor_html: '<p>旧</p>', task: {operation: 'review'}};
  const {ctx, calls, scheduled} = setup(current, (url) => {
    if (url.endsWith('?status=1')) return {id: 'd', state: 'idle', title: 't', review: [], task: {operation: 'review'}};
    return {id: 'd', state: 'idle', title: 't', body: '新正文', editor_html: '<p>新正文</p>', review: [], errors: {}};
  });
  await ctx.loadDocument('d', 1);
  assert.deepEqual(calls, ['/api/documents/d?status=1', '/api/documents/d']);
  assert.equal(ctx.current.body, '新正文');
  assert.equal(scheduled.length, 0);
});

test('first load fetches the full document, not the status view', async () => {
  const {ctx, calls} = setup(null, (url) => {
    assert.ok(!url.includes('?status=1'), url);
    return {id: 'd', state: 'idle', title: 't', body: '正文', editor_html: '<p>正文</p>', review: [], errors: {}};
  });
  await ctx.loadDocument('d', 1);
  assert.deepEqual(calls, ['/api/documents/d']);
  assert.equal(ctx.current.body, '正文');
});
