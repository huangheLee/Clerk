const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('static/app.js', 'utf8');
const render = app.slice(app.indexOf('function renderQuickList()'), app.indexOf('// 选择文件后即创建草稿并后台上传'));

function setup(upload) {
  const list = {hidden: false, children: [], replaceChildren(...items) {this.children = items;}};
  const context = vm.createContext({
    $: id => id === 'quick-list' ? list : {hidden: false},
    node: (tag, className, text) => ({tag, className, textContent: text || '', children: [], attrs: {},
      append(...items) {this.children.push(...items);}, setAttribute(key, value) {this.attrs[key] = value;}}),
    quickItems: [{name: '录音.mp3', file: {size: 2048}}],
    quickUploads: new Map([[0, upload]]),
    quickBusy: false, quickUploading: 1,
    displaySize: size => size + ' B',
    uploadFile() {}, syncModeLock() {}, ensureDraftAndUpload() {},
  });
  vm.runInContext(render, context);
  context.renderQuickList();
  return list;
}

test('upload progress bar spans the row, info and actions share one line above it', () => {
  const list = setup({status: 'uploading', uploaded: 1024});
  const [row] = list.children;
  assert.equal(row.children.length, 2);
  const [line, bar] = row.children;
  assert.equal(bar.tag, 'progress');
  assert.equal(bar.className, 'scan-progress');
  assert.equal(bar.max, 2048);
  assert.equal(bar.value, 1024);
  assert.equal(line.className, 'scan-line');
  const [info, actions] = line.children;
  assert.equal(info.className, 'scan-info');
  // 信息列只含名称、大小、状态文案，进度条不在其中。
  assert.equal(info.children.length, 3);
  assert.ok(info.children.every(child => child.tag !== 'progress'));
  assert.equal(info.children[2].textContent, '上传中 50%');
  assert.equal(actions.className, 'scan-controls');
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.match(css, /#quick-list \{ width: 100%; min-width: 0; \}/);
  assert.match(css, /#quick-list \.quick-file-row \{ display: grid; grid-template-columns: minmax\(0, 1fr\); width: 100%; min-width: 0;/);
});

test('failed upload keeps retry action on the info line, bar still full width', () => {
  const list = setup({status: 'failed', uploaded: 0, error: '网络中断'});
  const [row] = list.children;
  const [line, bar] = row.children;
  assert.equal(bar.tag, 'progress');
  const [info, actions] = line.children;
  assert.equal(info.children[2].textContent, '上传失败：网络中断');
  assert.equal(actions.children[0].textContent, '重试');
  assert.equal(actions.children[1].textContent, '移除');
});
