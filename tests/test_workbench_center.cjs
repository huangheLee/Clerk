const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/workflow.js', 'utf8');
const handler = source.slice(source.indexOf('  $("workbench-center").onclick'), source.indexOf('  $("workbench-tidy").onclick'));

async function center(input, width = 1200) {
  const widgets = structuredClone(input);
  const cards = (widgets || []).map(r => ({style: {}, offsetWidth: r.w, offsetLeft: r.x}));
  const wrap = {children: cards, clientWidth: width, scrollLeft: 200};
  const button = {};
  let saves = 0;
  vm.runInNewContext(handler, {workbenchWidgets: widgets,
    $: id => id === 'workbench-center' ? button : wrap,
    saveWorkbench: async options => {assert.equal(options.trimTop, false); saves++;},
  });
  await button.onclick();
  return {widgets, wrap, saves};
}

test('center all cards and zones as a group with equal outer whitespace', async () => {
  const input = [{x: 50, y: 180, w: 320, h: 120},
    {x: 390, y: 350, w: 360, h: 200, children: [{x: 0, title: 'child'}]}];
  const {widgets: r, wrap, saves} = await center(input);
  assert.equal(r[0].x, 250);
  assert.equal(1200 - r[1].x - r[1].w, 250);
  assert.equal(r[1].x - r[0].x, input[1].x - input[0].x);
  r.forEach((widget, i) => assert.deepEqual({...widget, x: input[i].x}, input[i]));
  assert.equal(wrap.scrollLeft, 0);
  assert.equal(saves, 1);
  assert.deepEqual((await center(r)).widgets, r);
});
test('center content initially far to the right', async () => {
  const {widgets: r} = await center([{x: 1500, y: 280, w: 320, h: 120}]);
  assert.equal(r[0].x, 440);
  assert.equal(r[0].y, 280);
});
test('remove outer whitespace without shrinking content wider than the viewport', async () => {
  const {widgets: r} = await center([{x: 250, y: 180, w: 1500, h: 120}]);
  assert.deepEqual(r, [{x: 0, y: 180, w: 1500, h: 120}]);
});
test('odd available width differs by at most one pixel', async () => {
  const {widgets: r} = await center([{x: 250, y: 180, w: 321, h: 120}]);
  assert.ok(Math.abs(r[0].x - (1200 - r[0].x - r[0].w)) <= 1);
});
test('skip unloaded, empty, and hidden canvases', async () => {
  assert.equal((await center(null)).saves, 0);
  assert.equal((await center([])).saves, 0);
  assert.equal((await center([{x: 250, y: 180, w: 320, h: 120}], 0)).saves, 0);
});
test('toolbar includes a center button', () => {
  assert.match(fs.readFileSync('static/index.html', 'utf8'), /id="workbench-center"[^>]*>居中<\/button>/);
});
