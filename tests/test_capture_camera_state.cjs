const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('static/app.js', 'utf8');
const setup = app.slice(app.indexOf('function setupCapture('), app.indexOf('const captureCtl'));

function context() {
  const elements = {};
  const classes = new Set();
  const added = [];
  const state = {modeChanged: false};
  const ctx = vm.createContext({
    $: id => elements[id] ||= {
      hidden: false, textContent: '', title: '', srcObject: null,
      play() { this.playedWhileHidden = this.hidden; return Promise.resolve(); },
      setAttribute(name, value) { this[name] = value; },
    },
    message() {},
    quickDialog: {classList: {toggle: (name, on) => on ? classes.add(name) : classes.delete(name)}},
    navigator: {mediaDevices: {getUserMedia: async () => ({getTracks: () => [{stop() {}}]})}},
    window: {},
    captureMime: () => 'audio/webm',
    MediaRecorder: class {
      constructor(stream, options) { this.state = 'recording'; this.mimeType = options?.mimeType || 'audio/webm'; }
      start() { if (this.ondataavailable) this.ondataavailable({data: {size: 10}}); }
      stop() { this.state = 'inactive'; if (this.onstop) this.onstop(); }
    },
    Blob: class { constructor(parts) { this.size = parts.reduce((sum, part) => sum + (part.size || 0), 0); } },
    File: class { constructor(parts, name, options) { this.name = name; this.type = options?.type; } },
    quickModeInputs: [{value: 'upload', checked: false}, {value: 'record', checked: true}],
    addQuickFiles(files) { added.push(...files); },
    updateQuickMode() { state.modeChanged = true; },
    setInterval: () => 0, clearInterval: () => {},
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
  });
  vm.runInContext(setup, ctx);
  return {ctx, elements, classes, added, state};
}

test('opening the camera enters the full-screen capture state and shows abandon', async () => {
  const {ctx, elements, classes} = context();
  const ctl = ctx.setupCapture('video', {
    preview: 'capture-preview', open: 'capture-open',
    start: 'capture-start', stop: 'capture-stop', time: 'capture-time',
  });
  assert.ok(!classes.has('camera-open'));
  assert.equal(elements['capture-abandon'].hidden, true);
  await elements['capture-open'].onclick();
  assert.ok(classes.has('camera-open'));
  assert.equal(elements['capture-abandon'].hidden, false);
  assert.equal(elements['capture-abandon']['aria-label'], '放弃拍摄');
  assert.equal(elements['capture-preview'].hidden, false);
  assert.equal(elements['capture-preview'].playedWhileHidden, false);
  assert.equal(elements['capture-open'].hidden, true);
  assert.equal(elements['capture-mirror'].hidden, false);
  assert.equal(elements['capture-fullscreen'].hidden, false);
  ctl.release();
  assert.ok(!classes.has('camera-open'));
  assert.equal(elements['capture-abandon'].hidden, true);
  assert.equal(elements['capture-preview'].hidden, true);
  assert.equal(elements['capture-open'].hidden, false);
  assert.equal(elements['capture-mirror'].hidden, true);
  assert.equal(elements['capture-fullscreen'].hidden, true);
});

const mirrorSrc = app.slice(app.indexOf('// 左右镜像'), app.indexOf('// 全屏拍摄'));
test('mirror toggle flips the preview and its pressed state', () => {
  const elements = {};
  const ctx = vm.createContext({
    $: id => elements[id] ||= {
      classList: {classes: new Set(), toggle(c, on) {on ? this.classes.add(c) : this.classes.delete(c);}},
      setAttribute(name, value) {this[name] = value;},
    },
  });
  vm.runInContext(mirrorSrc, ctx);
  elements['capture-mirror'].onclick();
  assert.ok(elements['capture-preview'].classList.classes.has('mirrored'));
  assert.equal(elements['capture-mirror']['aria-pressed'], 'true');
  elements['capture-mirror'].onclick();
  assert.ok(!elements['capture-preview'].classList.classes.has('mirrored'));
  assert.equal(elements['capture-mirror']['aria-pressed'], 'false');
});

test('record controls use a circular red start button and a square stop button', () => {
  const html = fs.readFileSync('static/index.html', 'utf8');
  assert.match(html, /id="capture-start" class="capture-record-btn" aria-label="开始录制"[^>]*><\/button>/);
  assert.match(html, /id="capture-stop" class="capture-stop-btn" aria-label="停止录制"[^>]*><\/button>/);
  assert.ok(html.includes('id="capture-mirror"'));
  assert.ok(html.includes('id="capture-fullscreen"'));
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.match(css, /\.capture-record-btn \{[^}]*border-radius: 50%; background: #e5484d/);
  assert.match(css, /\.capture-stop-btn \{[^}]*border-radius: 12px; background: #e5484d/);
  assert.ok(css.includes('.capture-preview.mirrored { transform: scaleX(-1); }'));
  assert.ok(css.includes('.quick-capture-box:fullscreen { width: 100vw; height: 100vh; border-radius: 0; }'));
});

test('recording audio shows the same abandon button without the camera state', async () => {
  const {ctx, elements, classes} = context();
  const ctl = ctx.setupCapture('audio', {start: 'record-start', stop: 'record-stop', time: 'record-time'});
  assert.equal(elements['capture-abandon'].hidden, true);
  await elements['record-start'].onclick();
  assert.ok(!classes.has('camera-open'));
  assert.equal(elements['capture-abandon'].hidden, false);
  assert.equal(elements['capture-abandon']['aria-label'], '放弃录音');
  assert.equal(elements['record-stop'].hidden, false);
  ctl.release();
  assert.equal(elements['capture-abandon'].hidden, true);
  assert.equal(elements['record-start'].hidden, false);
});

test('abandon, centered controls, and cover fit apply on desktop too', () => {
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.ok(!css.includes('#capture-abandon { display: none; }'));
  assert.match(css, /\.capture-preview \{[^}]*object-fit: cover/);
  assert.ok(css.includes('.quick-capture-box .capture-controls, .quick-record-box .capture-controls { justify-content: center; }'));
  const mobile = css.slice(css.lastIndexOf('@media (max-width: 780px)'));
  assert.ok(!mobile.includes('.quick-capture-box .capture-controls, .quick-record-box .capture-controls'));
  // 全屏拍摄态 PC 与移动端一致：不再包在媒体查询里，打开摄像头即占满弹窗。
  assert.ok(!css.includes('@media (pointer: coarse)'));
  assert.ok(css.includes('#quick-task-dialog.camera-open .capture-preview'));
  // 不依赖 object-fit 的覆盖几何：min-width/min-height 100% + 居中裁切。
  assert.ok(css.includes('min-width: 100%; min-height: 100%; max-height: none;'));
  assert.ok(css.includes('#quick-task-dialog.camera-open .quick-capture-box { position: relative; height: 100%; padding: 0; border: 0; background: #000; overflow: hidden; }'));
  assert.ok(css.includes('#quick-task-dialog.camera-open { height: calc(100dvh - 20px); }'));
  assert.ok(css.includes('#quick-task-dialog.camera-open #quick-list { display: none; }'));
});

test('stopping a recording keeps the current tab and queues the file for upload', async () => {
  const {ctx, elements, added, state} = context();
  ctx.setupCapture('audio', {start: 'record-start', stop: 'record-stop', time: 'record-time'});
  await elements['record-start'].onclick();
  elements['record-stop'].onclick();
  assert.equal(state.modeChanged, false);
  assert.equal(ctx.quickModeInputs.find(input => input.value === 'upload').checked, false);
  assert.equal(ctx.quickModeInputs.find(input => input.value === 'record').checked, true);
  assert.equal(added.length, 1);
  assert.match(added[0].name, /^录音 /);
});

const modeSrc = app.slice(app.indexOf('function updateQuickMode()'), app.indexOf('for (const input of quickModeInputs) input.onchange'));
test('the file list follows the active source tab so recorded files stay visible', () => {
  const panes = {};
  const list = {id: 'quick-list'};
  for (const id of ['quick-upload-pane', 'quick-link-pane', 'quick-scan-pane', 'quick-capture-pane', 'quick-record-pane', 'quick-library-pane']) {
    panes[id] = {hidden: false, children: [], append(child) {this.children.push(child);}};
  }
  panes['quick-upload-pane'].children.push(list);
  const ctx = vm.createContext({
    $: id => id === 'quick-list' ? list : panes[id],
    quickMode: () => 'capture',
    fileModes: ['upload', 'capture', 'record'],
    captureCtl: {release() {}}, recordCtl: {release() {}},
    quickDraft: 'x', message() {}, startQuickScan() {}, stopQuickScan() {}, syncModeLock() {},
  });
  vm.runInContext(modeSrc, ctx);
  ctx.updateQuickMode();
  assert.ok(panes['quick-capture-pane'].children.includes(list));
  assert.equal(panes['quick-capture-pane'].hidden, false);
  assert.equal(panes['quick-upload-pane'].hidden, true);
});

const mediaReadySrc = app.slice(app.indexOf('function mediaReady()'), app.indexOf('function syncModeLock'));
test('capture/record modes become ready once their recorded files finish uploading', () => {
  const ctx = vm.createContext({
    quickMode: () => 'capture', quickScanItems: [], quickLinkCount: 0,
    fileModes: ['upload', 'capture', 'record'],
    quickItems: [{}, {}], quickUploads: new Map([[0, {status: 'done'}], [1, {status: 'done'}]]),
  });
  vm.runInContext(mediaReadySrc, ctx);
  assert.equal(ctx.mediaReady(), true);
  ctx.quickUploads.set(1, {status: 'uploading'});
  assert.equal(ctx.mediaReady(), false);
  ctx.quickItems = [];
  assert.equal(ctx.mediaReady(), false);
});

test('the abandon button sits left of the close button in the dialog head', () => {
  const html = fs.readFileSync('static/index.html', 'utf8');
  const head = html.slice(html.indexOf('class="quick-head-actions"'), html.indexOf('id="quick-upload-pane"'));
  assert.ok(head.indexOf('id="capture-abandon"') > -1);
  assert.ok(head.indexOf('id="capture-abandon"') < head.indexOf('id="quick-cancel"'));
});
