const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('static/app.js', 'utf8');
const setup = app.slice(app.indexOf('function setupCapture('), app.indexOf('const captureCtl'));

function context() {
  const elements = {};
  const classes = new Set();
  const ctx = vm.createContext({
    $: id => elements[id] ||= {
      hidden: false, textContent: '', title: '', srcObject: null,
      play: () => Promise.resolve(), setAttribute(name, value) { this[name] = value; },
    },
    message() {},
    quickDialog: {classList: {toggle: (name, on) => on ? classes.add(name) : classes.delete(name)}},
    navigator: {mediaDevices: {getUserMedia: async () => ({getTracks: () => [{stop() {}}]})}},
    window: {},
    captureMime: () => 'audio/webm',
    MediaRecorder: class {
      constructor(stream, options) { this.state = 'recording'; this.mimeType = options?.mimeType || 'audio/webm'; }
      start() {} stop() { this.state = 'inactive'; }
    },
    setInterval: () => 0, clearInterval: () => {},
  });
  vm.runInContext(setup, ctx);
  return {ctx, elements, classes};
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
  assert.equal(elements['capture-open'].hidden, true);
  ctl.release();
  assert.ok(!classes.has('camera-open'));
  assert.equal(elements['capture-abandon'].hidden, true);
  assert.equal(elements['capture-preview'].hidden, true);
  assert.equal(elements['capture-open'].hidden, false);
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
  // 全屏拍摄态按触屏指针生效，横屏手机（宽于 780px）同样覆盖。
  const coarse = css.slice(css.indexOf('@media (pointer: coarse)'));
  assert.ok(coarse.includes('#quick-task-dialog.camera-open .capture-preview'));
  assert.ok(coarse.includes('object-fit: cover'));
});

test('the abandon button sits left of the close button in the dialog head', () => {
  const html = fs.readFileSync('static/index.html', 'utf8');
  const head = html.slice(html.indexOf('class="quick-head-actions"'), html.indexOf('id="quick-upload-pane"'));
  assert.ok(head.indexOf('id="capture-abandon"') > -1);
  assert.ok(head.indexOf('id="capture-abandon"') < head.indexOf('id="quick-cancel"'));
});
