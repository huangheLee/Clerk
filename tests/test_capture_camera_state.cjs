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
    $: id => elements[id] ||= {hidden: false, textContent: '', srcObject: null, play: () => Promise.resolve()},
    message() {},
    quickDialog: {classList: {toggle: (name, on) => on ? classes.add(name) : classes.delete(name)}},
    navigator: {mediaDevices: {getUserMedia: async () => ({getTracks: () => [{stop() {}}]})}},
    window: {},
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
  assert.equal(elements['capture-preview'].hidden, false);
  assert.equal(elements['capture-open'].hidden, true);
  ctl.release();
  assert.ok(!classes.has('camera-open'));
  assert.equal(elements['capture-abandon'].hidden, true);
  assert.equal(elements['capture-preview'].hidden, true);
  assert.equal(elements['capture-open'].hidden, false);
});

test('audio recording never enters the camera state', () => {
  const {ctx, elements, classes} = context();
  ctx.setupCapture('audio', {start: 'record-start', stop: 'record-stop', time: 'record-time'});
  assert.ok(!classes.has('camera-open'));
  assert.ok(!('capture-abandon' in elements));
});

test('the abandon button sits left of the close button in the dialog head', () => {
  const html = fs.readFileSync('static/index.html', 'utf8');
  const head = html.slice(html.indexOf('class="quick-head-actions"'), html.indexOf('id="quick-upload-pane"'));
  assert.ok(head.indexOf('id="capture-abandon"') > -1);
  assert.ok(head.indexOf('id="capture-abandon"') < head.indexOf('id="quick-cancel"'));
});
