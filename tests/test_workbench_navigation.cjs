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
    document: {body: {classList: {toggle() {}}}, querySelectorAll: () => []}, state: {poll: 0}, quickDialog: {open: false}});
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

test('file center owns the file list, group tabs and type filters, reachable from the sidebar heading', () => {
  const html = fs.readFileSync('static/index.html', 'utf8');
  const workbench = html.split('<section id="library"')[1].split('</section>')[0];
  const center = html.split('<section id="document-center"')[1].split('</section>')[0];
  assert.doesNotMatch(workbench, /id="library-list"/);
  assert.match(center, /id="library-list"/);
  assert.match(center, /id="file-center-group-tabs"/);
  assert.doesNotMatch(workbench, /id="workbench-group-create"/);
  assert.doesNotMatch(center, /id="file-center-group-create"/);
  assert.doesNotMatch(html, /id="history-add-group"/);
  assert.match(html, /id="history-new-task" type="button" class="dictionary-group-create"[^>]*aria-label="新建转录"[^>]*>\s*<svg/);
  const filters = [...center.matchAll(/data-filter="(\w+)"[^>]*>([^<]+)</g)].map(match => [match[1], match[2]]);
  assert.deepEqual(filters, [['image', '图片'], ['audio', '音频'], ['video', '视频'],
    ['text', '文本'], ['document', '文档'], ['all', '全部']]);
  assert.match(html, /id="directory-documents-link" href="#documents"[^>]*>[\s\S]*?<\/svg>文件中心<\/a>/);
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.match(css, /\.directory-heading \.directory-rules-link \{ flex: 1; min-width: 0; font-size: 14px; \}/);
  assert.doesNotMatch(css, /\.directory-icon/);
  assert.match(css, /\.directory-row > \.directory-link:first-child \{ margin-inline-start: 24px; \}/);
  assert.match(css, /\.directory-branch \{[\s\S]*?flex: 0 0 16px;[\s\S]*?margin-inline-start: 8px;/);
});

test('document tree uses the MiniDropdown SVG for branch expand and collapse', () => {
  assert.match(workflow, /document\.createElementNS\("http:\/\/www\.w3\.org\/2000\/svg", "svg"\)/);
  assert.match(workflow, /document\.createElementNS\("http:\/\/www\.w3\.org\/2000\/svg", "path"\)/);
  assert.match(workflow, /setAttribute\("data-name", "MiniDropdown"\)/);
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.match(css, /\.directory-branch-icon \{[\s\S]*?transform: rotate\(-90deg\);/);
  assert.match(css, /\.directory-branch\[aria-expanded="true"\] \.directory-branch-icon \{ transform: rotate\(0deg\); \}/);
});

test('file center rendering does not initialize a hidden workbench and vice versa', () => {
  const render = workflow.slice(workflow.indexOf('  function renderLibrary()'), workflow.indexOf('  // 工作台：最近编辑'));
  let loads = 0, renders = 0, fileLoads = 0;
  const context = vm.createContext({
    loadFileCenter() {fileLoads++;},
    $: id => ({hidden: id !== context.visible}),
    ensureWorkbench() {loads++;}, renderWorkbench() {renders++;},
  });
  vm.runInContext(render, context);
  context.visible = 'document-center';
  context.renderLibrary();
  assert.equal(fileLoads, 1);
  assert.equal(loads, 0);
  assert.equal(renders, 0);
  context.visible = 'library';
  context.renderLibrary();
  assert.equal(fileLoads, 1);
  assert.equal(loads, 1);
  assert.equal(renders, 1);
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
    clearWorkbenchSelection() {}, renderWorkbench() {}, saveWorkbench: async () => {saves++; return true;},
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

test('mobile reading leaves saved widget coordinates untouched', () => {
  const start = workflow.indexOf('  function layoutWorkbench() {');
  const end = workflow.indexOf('  function renderWorkbench()', start);
  const widgets = [{x: 120, y: 80, w: 320, h: 160}];
  let saves = 0;
  vm.runInNewContext(workflow.slice(start, end) + '\nlayoutWorkbench();', {
    $: () => ({clientWidth: 360, children: [{offsetWidth: 360, offsetHeight: 250}]}),
    window: {matchMedia: () => ({matches: true})},
    workbenchEditing: false,
    workbenchWidgets: widgets,
    saveWorkbench: () => { saves++; },
  });
  assert.deepEqual(widgets, [{x: 120, y: 80, w: 320, h: 160}]);
  assert.equal(saves, 0);
});
