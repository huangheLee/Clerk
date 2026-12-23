const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('static/app.js', 'utf8');
const workflow = fs.readFileSync('static/workflow.js', 'utf8');
const route = app.slice(app.indexOf('function route() {'), app.indexOf('$("history-new-task").onclick'));

function setup() {
  const elements = new Map();
  const $ = id => {
    if (!elements.has(id)) elements.set(id, {hidden: true, attrs: {},
      setAttribute(key, value) {this.attrs[key] = value;},
      removeAttribute(key) {delete this.attrs[key];}});
    return elements.get(id);
  };
  const context = vm.createContext({$, location: {hash: '#library'},
    document: {body: {classList: {toggle() {}}}}, state: {poll: 0}, quickDialog: {open: false}});
  vm.runInContext(route, context);
  return {$, go(hash) {context.location.hash = hash; context.route();}};
}

test('navigate between workbench and document center with the correct active menu', () => {
  const {$, go} = setup();
  go('#library');
  assert.equal($('library').hidden, false);
  assert.equal($('document-center').hidden, true);
  assert.equal($('directory-library-link').attrs['aria-current'], 'page');
  go('#documents');
  assert.equal($('library').hidden, true);
  assert.equal($('document-center').hidden, false);
  assert.equal($('directory-library-link').attrs['aria-current'], undefined);
  assert.equal($('directory-documents-link').attrs['aria-current'], 'page');
  go('#doc=' + 'a'.repeat(32));
  assert.equal($('library').hidden, true);
  assert.equal($('document-center').hidden, true);
  assert.equal($('document-editor').hidden, false);
  go('');
  assert.equal($('library').hidden, false);
  assert.equal($('document-center').hidden, true);
});

test('all documents live in document center, accessible from the sidebar heading', () => {
  const html = fs.readFileSync('static/index.html', 'utf8');
  const workbench = html.split('<section id="library"')[1].split('</section>')[0];
  const center = html.split('<section id="document-center"')[1].split('</section>')[0];
  assert.doesNotMatch(workbench, /全部文档|id="library-list"/);
  assert.match(center, /全部文档/);
  assert.match(center, /id="library-list"/);
  assert.match(html, /id="directory-documents-link" href="#documents"[^>]*>[\s\S]*?<\/svg>文档中心<\/a>/);
});

test('document list rendering does not initialize a hidden workbench', () => {
  const render = workflow.slice(workflow.indexOf('  function renderLibrary()'), workflow.indexOf('  // 工作台：最近编辑'));
  let loads = 0, renders = 0, docs = [];
  const context = vm.createContext({
    sortLibrary: () => [{id: 'doc'}], message() {}, libraryItem: doc => doc,
    $: id => id === 'library' ? {hidden: true} : {replaceChildren(...items) {docs = items;}},
    ensureWorkbench() {loads++;}, renderWorkbench() {renders++;},
  });
  vm.runInContext(render, context);
  context.renderLibrary();
  assert.equal(docs.length, 1);
  assert.equal(loads, 0);
  assert.equal(renders, 0);
});

test('editing enables the dotted grid and saving disables it', async () => {
  const start = workflow.indexOf('  let workbenchEditing = false;');
  const end = workflow.indexOf('  // 多选与群拖', start);
  const classes = new Set();
  const wrap = {classList: {add: name => classes.add(name), remove: name => classes.delete(name)}};
  const button = {};
  let saves = 0;
  vm.runInNewContext(workflow.slice(start, end), {
    $: id => id === 'workbench' ? wrap : button,
    clearWorkbenchSelection() {}, saveWorkbench: async () => {saves++; return true;},
  });
  await button.onclick();
  assert.ok(classes.has('editing'));
  assert.equal(button.textContent, '保存');
  await button.onclick();
  assert.ok(!classes.has('editing'));
  assert.equal(button.textContent, '编辑');
  assert.equal(saves, 1);
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.doesNotMatch(css.match(/\.workbench\s*\{([^}]*)\}/)[1], /background-image/);
  assert.match(css, /\.workbench\.editing\s*\{[^}]*radial-gradient/);
});
