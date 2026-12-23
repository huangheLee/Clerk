const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/workflow.js', 'utf8');
const handler = source.slice(source.indexOf('  $("workbench-tidy").onclick'), source.indexOf('  $("workbench-add-row").onclick'));

async function align(rects, limits = {}) {
  const widgets = rects.map(r => ({...r}));
  const trace = [];
  const cards = widgets.map((r, i) => {
    let width = r.w + 'px', left = r.x + 'px';
    const style = {
      get width() {return width;},
      set width(value) {width = value; trace.push([i, 'w', parseFloat(value)]);},
      get left() {return left;},
      set left(value) {left = value; trace.push([i, 'x', parseFloat(value)]);},
    };
    const card = {style,
      get offsetWidth() {return parseFloat(style.width);},
      get offsetHeight() {return r.h;},
      querySelectorAll() {return [{
        get clientWidth() {return card.offsetWidth - 30;},
        get scrollWidth() {return Math.max(card.offsetWidth - 30, limits[i]?.minContentWidth || 0);},
        clientHeight: r.h - 30,
        get scrollHeight() {return card.offsetWidth < (limits[i]?.wrapBelow || 0) ? r.h : r.h - 30;},
      }];},
    };
    return card;
  });
  const button = {};
  vm.runInNewContext(handler, {
    workbenchWidgets: widgets,
    $: id => id === 'workbench-tidy' ? button : {children: cards, clientWidth: 1200},
    workbenchFits: (r, others) => !others.some(p => r.x < p.x + p.w && p.x < r.x + r.w && r.y < p.y + p.h && p.y < r.y + r.h),
    sizeWorkbench() {}, saveWorkbench: async options => {assert.equal(options.trimTop, false);},
  });
  await button.onclick();
  widgets.forEach((r, i) => {
    assert.ok(Math.abs(r.x - rects[i].x) <= 100);
    assert.ok(Math.abs(r.y - rects[i].y) <= 100);
    assert.equal(r.h, rects[i].h);
    assert.ok(Math.abs(r.w - rects[i].w) <= 50);
    assert.equal(cards[i].offsetWidth, r.w);
    widgets.slice(i + 1).forEach(p => assert.ok(r.x + r.w <= p.x || p.x + p.w <= r.x || r.y + r.h <= p.y || p.y + p.h <= r.y));
  });
  return {widgets, trace};
}

test('apply left, right, then width alignment in three passes', async () => {
  const {widgets: r, trace} = await align([
    {x: 250, y: 180, w: 320, h: 120}, {x: 280, y: 350, w: 350, h: 120},
    {x: 290, y: 520, w: 340, h: 120},
  ]);
  assert.deepEqual(trace.filter(t => t[1] === 'x'), [
    [1, 'x', 250], [2, 'x', 250], [1, 'x', 220], [2, 'x', 230], [1, 'x', 250], [2, 'x', 250],
  ]);
  assert.equal(r[1].w, 320);
  assert.equal(r[2].w, 320);
});
test('reject narrowing when text overflows horizontally', async () => {
  const {widgets: r} = await align([{x: 250, y: 180, w: 320, h: 120}, {x: 280, y: 350, w: 350, h: 120}],
    {1: {minContentWidth: 310}});
  assert.equal(r[1].x, 220);
  assert.equal(r[1].w, 350);
});
test('reject narrowing when wrapping would hide content vertically', async () => {
  const {widgets: r} = await align([{x: 250, y: 180, w: 320, h: 120}, {x: 280, y: 350, w: 350, h: 120}],
    {1: {wrapBelow: 340}});
  assert.equal(r[1].x, 220);
  assert.equal(r[1].w, 350);
});
test('allow widening by exactly five cells', async () => {
  const {widgets: r} = await align([{x: 250, y: 180, w: 350, h: 120}, {x: 280, y: 350, w: 300, h: 120}]);
  assert.equal(r[1].x, 250);
  assert.equal(r[1].w, 350);
});
test('retain left alignment when width difference exceeds five cells', async () => {
  const {widgets: r} = await align([{x: 250, y: 180, w: 320, h: 120}, {x: 280, y: 350, w: 380, h: 120}]);
  assert.equal(r[1].x, 250);
  assert.equal(r[1].w, 380);
});
test('check cumulative movement against original position on every pass', async () => {
  const {widgets: r, trace} = await align([{x: 250, y: 180, w: 320, h: 120}, {x: 350, y: 350, w: 350, h: 120}]);
  assert.ok(!trace.some(t => t[0] === 1 && t[1] === 'x' && t[2] === 220));
  assert.equal(r[1].x, 250);
});
test('preserve isolated and side-by-side widgets and canvas whitespace', async () => {
  const input = [{x: 250, y: 280, w: 320, h: 120}, {x: 600, y: 280, w: 350, h: 120}];
  const {widgets} = await align(input);
  assert.deepEqual(widgets, input);
});
test('collision blocks alignment without moving unrelated widgets', async () => {
  const input = [{x: 250, y: 100, w: 320, h: 100}, {x: 0, y: 300, w: 260, h: 100}, {x: 280, y: 300, w: 360, h: 100}];
  const {widgets} = await align(input);
  assert.deepEqual(widgets, input);
});
test('workbench action is labeled align', () => {
  assert.match(fs.readFileSync('static/index.html', 'utf8'), /id="workbench-tidy"[^>]*>对齐<\/button>/);
});

test('align the supplied workbench: bottom todo with zone and lecturer with left todo', async () => {
  const input = [
    {type: 'zone', x: 262, y: 110, w: 330, h: 907},
    {type: 'zone', x: 612, y: 110, w: 330, h: 557},
    {type: 'recent', x: 962, y: 110, w: 360, h: 456},
    {type: 'table', x: 612, y: 677, w: 330, h: 274},
    {type: 'table', x: 962, y: 690, w: 360, h: 194},
    {type: 'text', x: 332, y: 20, w: 360, h: 40},
    {type: 'table', x: 232, y: 1030, w: 460, h: 304},
    {type: 'spacer', x: 1084, y: 1030, w: 180, h: 80},
  ];
  const {widgets: r} = await align(input);
  assert.equal(r[6].x, r[0].x);
  assert.equal(r[6].x, 262);
  assert.equal(r[6].w, 460);
  assert.equal(r[4].y, r[3].y);
  assert.equal(r[4].y, 677);
  assert.deepEqual(r[5], input[5]);
  assert.deepEqual(r[7], input[7]);
  assert.deepEqual((await align(r)).widgets, r);
});
test('do not align a row when the move would collide with the card above', async () => {
  const {widgets: r} = await align([
    {x: 250, y: 110, w: 320, h: 120},
    {x: 600, y: 0, w: 320, h: 150},
    {x: 600, y: 160, w: 320, h: 120},
  ]);
  assert.equal(r[2].y, 160);
});
