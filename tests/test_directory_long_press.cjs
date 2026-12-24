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
  const ghost = {classList: {add() {}}, setAttribute() {}, style: {}, removed: false, remove() {this.removed = true;}};
  const row = {dataset: {}, getBoundingClientRect: () => ({left: 5, top: 10, width: 200}),
    cloneNode: () => ghost};
  const appended = [];
  const handle = {captured: null, title: '', clickSuppressors: 0,
    setPointerCapture(id) {this.captured = id;},
    hasPointerCapture(id) {return this.captured === id;},
    addEventListener(type) {if (type === 'click') this.clickSuppressors++;},
    removeEventListener(type) {if (type === 'click') this.clickSuppressors--;}};
  const state = {committed: false};
  const ctx = vm.createContext({
    moving: false, directoryLoading: false, dragging: null, dropRow: null, touchDragActive: false,
    dragGhost: null, dragGhostOffset: {x: 0, y: 0},
    endDrag() {this.dragging = null; this.touchDragActive = false; this.dragGhost?.remove(); this.dragGhost = null;},
    previewDrop() {}, commitDrop() {state.committed = true;},
    navigator: {vibrate() {}},
    document: {body: {append(node) {appended.push(node);}}, elementFromPoint: () => null},
    setTimeout, clearTimeout,
  });
  ctx.commitDrop = () => {state.committed = true; ctx.endDrag();};
  const link = {title: ''};
  vm.runInContext(enableDrag, ctx);
  ctx.enableDrag(item, row, link, handle, 'doc1');
  return {ctx, item, handle, link, state, ghost, appended, probe: expr => vm.runInContext(expr, ctx)};
}

test('touch drag activates only after a 1s long press', async () => {
  const {item, handle, state, ghost, appended, probe} = setup();
  handle.onpointerdown({pointerType: 'touch', clientX: 10, clientY: 10, pointerId: 1});
  assert.equal(probe('dragging'), null);
  assert.equal(handle.captured, null);
  await wait(1100);
  assert.equal(probe('dragging'), item);
  assert.equal(probe('touchDragActive'), true);
  assert.equal(handle.captured, 1);
  assert.ok(item.classList.classes.has('dragging'));
  // 激活即产生带阴影的悬浮副本，跟随手指移动，松手移除。
  assert.deepEqual(appended, [ghost]);
  assert.equal(ghost.style.width, '200px');
  handle.onpointermove({pointerId: 1, clientX: 40, clientY: 60});
  assert.equal(ghost.style.left, '35px');
  assert.equal(ghost.style.top, '60px');
  handle.onpointerup({pointerId: 1});
  assert.equal(state.committed, true);
  assert.equal(probe('touchDragActive'), false);
  assert.equal(handle.clickSuppressors, 1);
  assert.equal(ghost.removed, true);
});

test('a short tap neither commits a drop nor swallows the navigation click', async () => {
  // 触屏指针自带隐式捕获：短按松手不得触发提交（曾误用 hasPointerCapture 判断）。
  const {handle, state, probe} = setup();
  handle.onpointerdown({pointerType: 'touch', clientX: 10, clientY: 10, pointerId: 5});
  await wait(300);
  handle.onpointerup({pointerId: 5});
  assert.equal(state.committed, false);
  assert.equal(handle.clickSuppressors, 0);
  assert.equal(probe('dragging'), null);
});

test('the native long-press link menu is suppressed on the anchor', () => {
  const {link, handle} = setup();
  let prevented = 0;
  const event = {preventDefault() {prevented++;}};
  link.oncontextmenu(event);
  handle.oncontextmenu(event);
  assert.equal(prevented, 2);
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.ok(css.includes('.directory-row[data-id] .directory-link { -webkit-touch-callout: none;'));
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
