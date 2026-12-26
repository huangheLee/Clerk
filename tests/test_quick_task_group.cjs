const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('static/app.js', 'utf8');
const open = app.slice(app.indexOf('async function openQuickTask()'), app.indexOf('async function submitQuick('));
const groups = [{id: 'a', name: '皇道瑜伽'}, {id: 'b', name: '紫荆'}];

function setup(shared, taskGroups = groups) {
  const elements = {};
  const context = vm.createContext({
    $: id => elements[id] ||= {value: '', textContent: '', disabled: false},
    quickItems: [], quickDraft: null, quickDraftKey: '', quickUploads: new Map(), quickLinkCount: 0,
    quickLibraryFiles: [], quickLibrarySelected: new Set(),
    quickAborted: false, quickBusy: false, quickGroupId: '', quickGroupsReady: false,
    cleanupQuickScan() {}, quickModeInputs: [{checked: false}], updateQuickMode() {},
    message() {}, quickLocked() {}, quickDialog: {showModal() {}},
    ensureTaskGroups: async () => {},
    api: async () => ({task_groups: taskGroups}),
    window: {getSharedGroupId: () => shared},
  });
  vm.runInContext(open, context);
  return {context, elements};
}

test('the dialog fixes the group to the one selected outside', async () => {
  const {context, elements} = setup('b');
  await context.openQuickTask();
  assert.equal(context.quickGroupId, 'b');
  assert.equal(context.quickGroupsReady, true);
  assert.equal(elements['quick-group-name'].textContent, '紫荆');
});

test('without a shared selection the group fixes to the first group', async () => {
  const {context, elements} = setup(null);
  await context.openQuickTask();
  assert.equal(context.quickGroupId, 'a');
  assert.equal(elements['quick-group-name'].textContent, '皇道瑜伽');
});

test('a shared group missing from the list falls back to the first group', async () => {
  const {context} = setup('gone');
  await context.openQuickTask();
  assert.equal(context.quickGroupId, 'a');
});

test('with no groups the fixed group stays empty and submission is blocked', async () => {
  const {context, elements} = setup(null, []);
  await context.openQuickTask();
  assert.equal(context.quickGroupId, '');
  assert.equal(context.quickGroupsReady, true);
  assert.equal(elements['quick-group-name'].textContent, '');
});

test('the group selector markup is gone and the name sits in the dialog head', () => {
  const html = fs.readFileSync('static/index.html', 'utf8');
  assert.ok(!html.includes('id="quick-group"'));
  assert.ok(!html.includes('quick-group-combo'));
  const head = html.slice(html.indexOf('class="quick-dialog-head"'), html.indexOf('id="quick-upload-pane"'));
  assert.match(head, /id="quick-group-name"/);
});
