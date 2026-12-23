const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/workflow.js', 'utf8');
const handler = source.slice(source.indexOf('  $("workbench-tidy").onclick'), source.indexOf('  $("workbench-add-row").onclick'));

async function tidy(rects) {
  const widgets = rects.map(r => ({...r}));
  const cards = widgets.map(r => ({style: {},
    get offsetWidth() { return parseFloat(this.style.width) || r.w; },
    get offsetHeight() { return parseFloat(this.style.height) || r.h; },
  }));
  const button = {};
  vm.runInNewContext(handler, {
    workbenchWidgets: widgets,
    $: id => id === 'workbench-tidy' ? button : {children: cards, clientWidth: 1200},
    workbenchFits: (r, others) => !others.some(p => r.x < p.x + p.w && p.x < r.x + r.w && r.y < p.y + p.h && p.y < r.y + r.h),
    sizeWorkbench() {}, saveWorkbench: async options => {assert.equal(options.trimTop, false);},
  });
  await button.onclick();
  widgets.forEach((r, i) => {
    for (const key of ['x', 'y']) assert.ok(Math.abs(r[key] - rects[i][key]) <= 100);
    for (const key of ['w', 'h']) assert.ok(Math.abs(r[key] - rects[i][key]) <= 50);
    widgets.slice(i + 1).forEach(p => assert.ok(r.x + r.w <= p.x || p.x + p.w <= r.x || r.y + r.h <= p.y || p.y + p.h <= r.y));
  });
  return widgets;
}

test('close five-cell horizontal and vertical gaps for cards and zones', async () => {
  const r = await tidy([{x: 0, y: 0, w: 320, h: 120}, {x: 370, y: 0, w: 320, h: 120}, {x: 0, y: 170, w: 320, h: 120}]);
  assert.equal(r[1].x - r[0].x - r[0].w, 20);
  assert.equal(r[2].y - r[0].y - r[0].h, 10);
});
test('preserve widths and heights when moving can fix spacing', async () => {
  const r = await tidy([{x: 0, y: 0, w: 320, h: 120}, {x: 370, y: 20, w: 320, h: 160}, {x: 20, y: 200, w: 360, h: 120}]);
  assert.equal(r[1].h, 160);
  assert.equal(r[1].x, 340);
  assert.equal(r[1].y, 0);
  assert.equal(r[2].w, 360);
  assert.equal(r[2].x, 0);
  assert.equal(r[2].y, 170);
});
test('preserve dimensions and positions outside the allowed adjustment', async () => {
  const r = await tidy([{x: 0, y: 0, w: 320, h: 120}, {x: 500, y: 0, w: 320, h: 180}, {x: 0, y: 400, w: 380, h: 120}]);
  assert.equal(r[1].x, 500);
  assert.equal(r[1].h, 180);
  assert.equal(r[2].y, 400);
  assert.equal(r[2].w, 380);
});
test('do not resize into an unprocessed neighbor', async () => {
  const r = await tidy([{x: 0, y: 0, w: 320, h: 160}, {x: 340, y: 0, w: 320, h: 120}, {x: 340, y: 130, w: 320, h: 120}]);
  assert.equal(r[1].h, 120);
});
test('measure movement from actual coordinates rather than rounded origins', async () => {
  await tidy([{x: 0, y: 0, w: 320, h: 120}, {x: 441, y: 0, w: 320, h: 120}]);
});

test('widen narrow gaps by moving without changing dimensions', async () => {
  const r = await tidy([{x: 0, y: 0, w: 320, h: 120}, {x: 320, y: 0, w: 350, h: 150}, {x: 0, y: 120, w: 300, h: 140}]);
  assert.equal(r[1].x, 340);
  assert.equal(r[1].w, 350);
  assert.equal(r[1].h, 150);
  assert.equal(r[2].y, 130);
  assert.equal(r[2].w, 300);
  assert.equal(r[2].h, 140);
});
test('resize only when the position-only candidate collides', async () => {
  const r = await tidy([{x: 0, y: 0, w: 320, h: 120}, {x: 370, y: 0, w: 320, h: 160}, {x: 340, y: 150, w: 320, h: 120}]);
  assert.equal(r[1].x, 340);
  assert.equal(r[1].h, 120);
});

test('row alignment wins over a conflicting vertical gap', async () => {
  const r = await tidy([{x: 600, y: 0, w: 320, h: 120}, {x: 230, y: 180, w: 320, h: 120}, {x: 600, y: 190, w: 320, h: 120}]);
  assert.equal(r[2].y, r[1].y);
  assert.equal(r[2].x - r[1].x - r[1].w, 20);
});
test('isolated widgets retain top and left canvas whitespace', async () => {
  const r = await tidy([{x: 250, y: 280, w: 320, h: 120}]);
  assert.equal(r[0].x, 250);
  assert.equal(r[0].y, 280);
});
