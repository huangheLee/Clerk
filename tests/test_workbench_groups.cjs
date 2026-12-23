const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/workflow.js', 'utf8');
const functions = source.slice(source.indexOf('  function renderWorkbenchGroupTabs()'), source.indexOf('  function workbenchLink('));
const groups = [{id: 'a', name: '课程'}, {id: 'b', name: '活动'}];
const deferred = () => {let resolve; const promise = new Promise(r => {resolve = r;}); return {promise, resolve};};
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup(api) {
  const elements = new Map();
  function node() {
    return {dataset: {}, style: {}, children: [], scrollLeft: 0, classList: {remove() {}},
      setAttribute(key, value) {this[key] = value;},
      replaceChildren(...children) {this.children = children;}};
  }
  const $ = id => {if (!elements.has(id)) elements.set(id, node()); return elements.get(id);};
  $('library').hidden = false;
  const messages = [];
  const context = vm.createContext({$, node, workbenchWidgets: [{id: 'recent', type: 'recent', x: 250, y: 20}],
    workbenchLoading: false, workbenchLoad: 0, workbenchGroupId: 'a', workbenchGroups: groups,
    workbenchSavePending: Promise.resolve(true), workbenchEditing: false, shared: 'a',
    window: {scrollX: 0, getSharedGroupId: () => context.shared,
      setSharedGroupId: id => {context.shared = id;}, scrollTo() {}, scrollBy() {}},
    ensureTaskGroups: async () => {}, clearWorkbenchSelection() {},
    api: async (url, options) => {
      if (url === '/api/task-groups') return {task_groups: groups};
      return api(url, options);
    }, renderWorkbench() {}, message: (...args) => messages.push(args), location: {},
  });
  vm.runInContext(functions, context);
  return {context, $, messages};
}

test('late canvas response cannot overwrite a newer group selection', async () => {
  const a = deferred(), b = deferred();
  const {context: c, $} = setup(url => url.endsWith('group=a') ? a.promise : b.promise);
  const first = c.ensureWorkbench(true);
  await tick();
  c.shared = 'b';
  const second = c.ensureWorkbench(true);
  await tick();
  b.resolve({widgets: [{id: 'b-card'}]});
  await second;
  a.resolve({widgets: [{id: 'a-card'}]});
  await first;
  assert.equal(c.workbenchGroupId, 'b');
  assert.equal(c.workbenchWidgets[0].id, 'b-card');
  assert.equal($('workbench').inert, false);
});

test('wait for current group save before loading another canvas', async () => {
  const writing = deferred();
  const calls = [];
  const {context: c} = setup((url, options) => {
    calls.push([url, options?.method]);
    if (options) return writing.promise;
    return {widgets: [{id: 'b-card'}]};
  });
  const saving = c.saveWorkbench({trimTop: false});
  c.shared = 'b';
  const switching = c.ensureWorkbench(true);
  await tick();
  assert.deepEqual(calls, [['/api/workbench?group=a', 'PUT']]);
  writing.resolve({widgets: [{id: 'saved-a'}]});
  await saving;
  await switching;
  assert.deepEqual(calls[1], ['/api/workbench?group=b', undefined]);
  assert.equal(c.workbenchWidgets[0].id, 'b-card');
});

test('save failure keeps the original canvas and selection', async () => {
  const {context: c, messages} = setup(() => {throw new Error('offline');});
  assert.equal(await c.saveWorkbench({trimTop: false}), false);
  c.shared = 'b';
  await c.ensureWorkbench(true);
  assert.equal(c.shared, 'a');
  assert.equal(c.workbenchGroupId, 'a');
  assert.equal(c.workbenchWidgets[0].id, 'recent');
  assert.ok(messages.some(item => item[1].includes('保存失败')));
});

test('leaving workbench before load finishes preserves the other menu selection', async () => {
  const loading = deferred();
  const {context: c, $} = setup(() => loading.promise);
  const request = c.ensureWorkbench(true);
  await tick();
  $('library').hidden = true;
  c.shared = 'b';
  loading.resolve({widgets: [{id: 'late'}]});
  await request;
  assert.equal(c.shared, 'b');
  assert.equal(c.workbenchWidgets[0].id, 'recent');
});

test('reuse group tab nodes and keep horizontal tab scroll position', () => {
  const {context: c, $} = setup(() => {});
  c.renderWorkbenchGroupTabs();
  const first = $('workbench-group-tabs').children[0];
  $('workbench-group-tabs').scrollLeft = 80;
  c.shared = 'b';
  c.renderWorkbenchGroupTabs();
  assert.equal($('workbench-group-tabs').children[0], first);
  assert.equal($('workbench-group-tabs').scrollLeft, 80);
  assert.equal($('workbench-group-tabs').children[1]['aria-selected'], 'true');
});

test('switching from edit mode saves the old canvas and locks the new one', async () => {
  const calls = [];
  const {context: c} = setup((url, options) => {
    calls.push([url, options?.method]);
    return options ? {widgets: JSON.parse(options.body).widgets} : {widgets: [{id: 'b-card'}]};
  });
  c.workbenchEditing = true;
  c.shared = 'b';
  await c.ensureWorkbench(true);
  assert.deepEqual(calls, [['/api/workbench?group=a', 'PUT'], ['/api/workbench?group=b', undefined]]);
  assert.equal(c.workbenchEditing, false);
  assert.equal(c.workbenchWidgets[0].id, 'b-card');
});
