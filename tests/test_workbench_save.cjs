const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/workflow.js', 'utf8');
const save = source.slice(source.indexOf('  async function saveWorkbench('), source.indexOf('  function workbenchLink('));

for (const marginTop of ['0px', '-80px']) {
  test(`save trims only the top and preserves horizontal space (margin ${marginTop})`, async () => {
    const widgets = [{id: 'card', x: 250, y: 180, w: 320, h: 120},
      {id: 'zone', x: 620, y: 350, w: 360, h: 200}];
    const wrap = {style: {marginTop}, scrollLeft: 90};
    let sent, scroll;
    const context = vm.createContext({
      workbenchWidgets: widgets, workbenchGroupId: "group-a", workbenchSavePending: Promise.resolve(true),
      $: () => wrap,
      window: {scrollX: 45, scrollTo: (x, y) => {scroll = [x, y];},
        scrollBy: (x, y) => {scroll = [45 + x, 500 + y];}},
      api: async (url, options) => {sent = JSON.parse(options.body); return sent;},
      renderWorkbench() {wrap.scrollLeft = 0;},
      message() {assert.fail('save should succeed');},
    });
    vm.runInContext(save, context);
    await context.saveWorkbench();
    assert.deepEqual(sent.widgets, [{...widgets[0], x: 250, y: 20}, {...widgets[1], x: 620, y: 190}]);
    assert.equal(wrap.style.marginTop, '0px');
    assert.equal(wrap.scrollLeft, 90);
    assert.equal(scroll[0], 45);
    assert.equal(scroll[1], marginTop === '0px' ? 340 : 0);
  });
}

test('tidy persists without trimming top or left whitespace', async () => {
  const widgets = [{id: 'card', x: 250, y: 280, w: 320, h: 120}];
  const wrap = {style: {marginTop: '-80px'}, scrollLeft: 90};
  let sent;
  const context = vm.createContext({workbenchWidgets: widgets, workbenchGroupId: "group-a", workbenchSavePending: Promise.resolve(true), $: () => wrap,
    window: {scrollX: 45, scrollTo() {assert.fail('tidy must retain the viewport');},
      scrollBy() {assert.fail('tidy must retain the viewport');}},
    api: async (url, options) => {sent = JSON.parse(options.body); return sent;},
    renderWorkbench() {}, message() {assert.fail('save should succeed');}});
  vm.runInContext(save, context);
  await context.saveWorkbench({trimTop: false});
  assert.deepEqual(sent.widgets, widgets);
  assert.equal(wrap.style.marginTop, '-80px');
});
