const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/workflow.js', 'utf8');
const enableDrag = source.slice(source.indexOf('function enableDrag('), source.indexOf('directory.ondragover'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function setup() {
  const item = {classList: {classes: new Set(), add(c) {this.classes.add(c);}, remove(c) {this.classes.delete(c);}},
    firstElementChild: {dataset: {id: 'doc1'}}};
  const handle = {captured: null, title: '',
    setPointerCapture(id) {this.captured = id;},
    hasPointerCapture(id) {return this.captured === id;},
    addEventListener() {}};
  const state = {committed: false};
  const ctx = vm.createContext({
    moving: false, directoryLoading: false, dragging: null, dropRow: null, touchDragActive: false,
    endDrag() {this.dragging = null; this.touchDragActive = false;},
    previewDrop() {}, commitDrop() {state.committed = true;},
    navigator: {vibrate() {}},
    setTimeout, clearTimeout,
  });
  vm.runInContext(enableDrag, ctx);
  ctx.enableDrag(item, {dataset: {}}, {title: ''}, handle, 'doc1');
  return {ctx, item, handle, state, probe: expr => vm.runInContext(expr, ctx)};
}

test('touch drag activates only after a 1s long press', async () => {
  const {item, handle, state, probe} = setup();
  handle.onpointerdown({pointerType: 'touch', clientX: 10, clientY: 10, pointerId: 1});
  assert.equal(probe('dragging'), null);
  assert.equal(handle.captured, null);
  await wait(1100);
  assert.equal(probe('dragging'), item);
  assert.equal(probe('touchDragActive'), true);
  assert.equal(handle.captured, 1);
  assert.ok(item.classList.classes.has('dragging'));
  handle.onpointerup({pointerId: 1});
  assert.equal(state.committed, true);
  assert.equal(probe('touchDragActive'), false);
});

test('moving before the long press completes keeps normal scrolling', async () => {
  const {handle, probe} = setup();
  handle.onpointerdown({pointerType: 'touch', clientX: 10, clientY: 10, pointerId: 2});
  handle.onpointermove({pointerId: 2, clientX: 10, clientY: 30});
  await wait(1100);
  assert.equal(probe('dragging'), null);
  assert.equal(handle.captured, null);
});

test('mouse pointers never start the long-press timer', async () => {
  const {handle, probe} = setup();
  handle.onpointerdown({pointerType: 'mouse', clientX: 10, clientY: 10, pointerId: 3});
  await wait(1100);
  assert.equal(probe('dragging'), null);
});
