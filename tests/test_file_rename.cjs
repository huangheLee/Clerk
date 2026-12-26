const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('static/workflow.js', 'utf8');
const src = app.slice(app.indexOf('const fileRenameDialog = $("file-rename-dialog");'),
  app.indexOf('// 预览弹窗删除文件后刷新文件中心列表。'));

function setup() {
  const elements = {};
  const calls = [];
  let refreshed = 0;
  const el = (id) => elements[id] ||= {
    value: '', textContent: '', disabled: false, hidden: false,
    select() { this.selected = true; }, showModal() { this.open = true; }, close() { this.open = false; },
  };
  const ctx = vm.createContext({
    $: el,
    api: async (url, options) => { calls.push({url, options}); return {name: 'ok'}; },
    json: (method, body) => ({method, body: JSON.stringify(body), headers: {'Content-Type': 'application/json'}}),
    loadFileCenter() { refreshed++; },
  });
  vm.runInContext(src, ctx);
  return {ctx, elements, calls, refreshed: () => refreshed};
}

test('text rename strips .txt in the input and targets the output', () => {
  const {ctx, elements} = setup();
  ctx.openFileRename({job_id: 'j', type: 'text', name: '转录.txt', url: '/api/jobs/j/outputs/0'});
  assert.equal(elements['file-rename-value'].value, '转录');
  assert.equal(elements['file-rename-dialog'].open, true);
});

test('media rename keeps the full filename and targets the file', async () => {
  const {ctx, elements, calls, refreshed} = setup();
  ctx.openFileRename({job_id: 'j', type: 'audio', name: '会议.m4a', url: '/api/jobs/j/files/2'});
  assert.equal(elements['file-rename-value'].value, '会议.m4a');
  elements['file-rename-value'].value = '新会议';
  await elements['file-rename-form'].onsubmit({preventDefault() {}});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/jobs/j/rename');
  assert.equal(calls[0].options.method, 'PUT');
  assert.deepEqual(JSON.parse(calls[0].options.body), {kind: 'file', index: 2, name: '新会议'});
  assert.equal(refreshed(), 1);
  assert.equal(elements['file-rename-dialog'].open, false);
});

test('empty name shows an error and does not call the API', async () => {
  const {ctx, elements, calls} = setup();
  ctx.openFileRename({job_id: 'j', type: 'video', name: '录像.mp4', url: '/api/jobs/j/files/0'});
  elements['file-rename-value'].value = '   ';
  await elements['file-rename-form'].onsubmit({preventDefault() {}});
  assert.equal(calls.length, 0);
  assert.equal(elements['file-rename-error'].textContent, '请输入文件名。');
});
