const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('static/app.js', 'utf8');
const open = app.slice(app.indexOf('async function openQuickTask()'), app.indexOf('async function submitQuick('));
const groups = [{id: 'a', name: '皇道瑜伽'}, {id: 'b', name: '紫荆'}];

function setup(shared, taskGroups = groups) {
  const select = {options: [], disabled: false, _value: '',
    replaceChildren(...options) {this.options = options; this._value = options[0]?.value ?? '';},
    get value() {return this._value;},
    set value(value) {if (this.options.some(option => option.value === value)) this._value = value;},
    get selectedOptions() {return this.options.filter(option => option.value === this._value);}};
  const labels = [];
  const context = vm.createContext({
    Option: class {constructor(text, value) {this.textContent = text; this.value = value;}},
    $: id => id === 'quick-group' ? select : {value: ''},
    quickItems: [], quickDraft: null, quickDraftKey: '', quickUploads: new Map(), quickLinkCount: 0,
    quickAborted: false, quickBusy: false,
    cleanupQuickScan() {}, quickModeInputs: [{checked: false}], updateQuickMode() {},
    message() {}, quickLocked() {}, quickDialog: {showModal() {}},
    syncGroupCombo() {labels.push(select.selectedOptions[0]?.textContent || '请选择分组');},
    ensureTaskGroups: async () => {},
    api: async () => ({task_groups: taskGroups}),
    window: {getSharedGroupId: () => shared},
  });
  vm.runInContext(open, context);
  return {context, select, labels};
}

test('new transcription task preselects the group chosen outside the dialog', async () => {
  const {context, select, labels} = setup('b');
  await context.openQuickTask();
  assert.equal(select.value, 'b');
  assert.equal(labels.at(-1), '紫荆');
});

test('without a shared selection the required group defaults to the first group', async () => {
  const {context, select, labels} = setup(null);
  await context.openQuickTask();
  assert.equal(select.value, 'a');
  assert.equal(labels.at(-1), '皇道瑜伽');
});

test('a shared group missing from the list falls back to the first group', async () => {
  const {context, select} = setup('gone');
  await context.openQuickTask();
  assert.equal(select.value, 'a');
});

test('with no groups the select stays empty and the label asks to pick one', async () => {
  const {context, select, labels} = setup(null, []);
  await context.openQuickTask();
  assert.equal(select.value, '');
  assert.equal(select.options.length, 0);
  assert.equal(labels.at(-1), '请选择分组');
});
