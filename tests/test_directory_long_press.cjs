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
  const link = {title: 'doc1', draggable: true, captured: null, clickSuppressors: 0, listeners: {},
    setPointerCapture(id) {this.captured = id;},
    addEventListener(type, listener) {if (type === 'click') this.clickSuppressors++; else this.listeners[type] = listener;},
    removeEventListener(type) {if (type === 'click') this.clickSuppressors--;}};
  const state = {committed: false};
  const ctx = vm.createContext({
    moving: false, directoryLoading: false, dragging: null, dropRow: null, touchDragActive: false,
    dragGhost: null, dragGhostOffset: {x: 0, y: 0},
    endDrag() {this.dragging = null; this.touchDragActive = false; this.dragGhost?.remove(); this.dragGhost = null;},
    rowAtPoint() {return null;}, previewDrop() {}, commitDrop() {state.committed = true;},
    navigator: {vibrate() {}},
    document: {body: {append(node) {appended.push(node);}}, elementFromPoint: () => null},
    setTimeout, clearTimeout,
  });
  ctx.commitDrop = () => {state.committed = true; ctx.endDrag();};
  vm.runInContext(enableDrag, ctx);
  ctx.enableDrag(item, row, link, 'doc1');
  const touch = (x, y, identifier = 1) => ({clientX: x, clientY: y, identifier});
  return {ctx, item, link, state, ghost, appended, touch, probe: expr => vm.runInContext(expr, ctx)};
}

test('touch drag activates after a short long press anywhere on the link', async () => {
  const {item, link, state, ghost, appended, touch, probe} = setup();
  link.ontouchstart({touches: [touch(10, 10)]});
  assert.equal(probe('dragging'), null);
  assert.equal(link.draggable, false);
  await wait(650);
  assert.equal(probe('dragging'), item);
  assert.equal(probe('touchDragActive'), true);
  assert.ok(item.classList.classes.has('dragging'));
  // 激活即产生轻浅半透明的悬浮副本，跟随手指移动，松手移除。
  assert.deepEqual(appended, [ghost]);
  assert.equal(ghost.style.width, '200px');
  let prevented = false;
  link.listeners.touchmove({touches: [touch(40, 60)], preventDefault() {prevented = true;}});
  assert.equal(prevented, true);
  assert.equal(ghost.style.left, '35px');
  assert.equal(ghost.style.top, '60px');
  link.ontouchend({changedTouches: [touch(40, 60)]});
  assert.equal(link.draggable, true);
  assert.equal(state.committed, true);
  assert.equal(probe('touchDragActive'), false);
  assert.equal(link.clickSuppressors, 1);
  assert.equal(ghost.removed, true);
});

test('a short tap neither commits a drop nor swallows the navigation click', async () => {
  const {link, state, touch, probe} = setup();
  link.ontouchstart({touches: [touch(10, 10, 5)]});
  await wait(100);
  link.ontouchend({changedTouches: [touch(10, 10, 5)]});
  assert.equal(state.committed, false);
  assert.equal(link.clickSuppressors, 0);
  assert.equal(probe('dragging'), null);
});

test('the native long-press link menu is suppressed on the anchor', () => {
  const {link} = setup();
  let prevented = 0;
  const event = {preventDefault() {prevented++;}};
  link.oncontextmenu(event);
  assert.equal(prevented, 1);
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.match(css, /\.directory-row\[data-id\] \.directory-link \{[^}]*touch-action: pan-y;[^}]*-webkit-touch-callout: none;/);
  assert.match(css, /\.directory-list li\.dragging > \.directory-row:hover \{[^}]*box-shadow: none; opacity: \.45;/);
  assert.match(css, /\.directory-row\.drag-ghost \{[^}]*outline: none; box-shadow: none; opacity: \.58;/);
  assert.match(css, /\.directory-row\.drag-ghost \.directory-link \{ background: transparent; font-weight: 400; \}/);
});

test('moving before the long press completes keeps normal scrolling', async () => {
  const {link, touch, probe} = setup();
  link.ontouchstart({touches: [touch(10, 10, 2)]});
  let prevented = false;
  link.listeners.touchmove({touches: [touch(10, 30, 2)], preventDefault() {prevented = true;}});
  await wait(650);
  assert.equal(prevented, false);
  assert.equal(probe('dragging'), null);
});

test('small finger drift keeps the long press active', async () => {
  const {link, touch, probe} = setup();
  link.ontouchstart({touches: [touch(10, 10)]});
  link.listeners.touchmove({touches: [touch(19, 19)], preventDefault() {}});
  await wait(650);
  assert.notEqual(probe('dragging'), null);
  link.ontouchcancel();
});

test('mouse pointers never start the long-press timer', async () => {
  const {link, probe} = setup();
  link.onpointerdown({pointerType: 'mouse', clientX: 10, clientY: 10, pointerId: 3});
  await wait(650);
  assert.equal(probe('dragging'), null);
});
