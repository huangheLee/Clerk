const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync('static/index.html', 'utf8');
const wf = fs.readFileSync('static/workflow.js', 'utf8');
const showDir = wf.slice(wf.indexOf('function showDirectory('), wf.indexOf('directoryToggle.onclick'));

test('the directory toggle is the animated hamburger icon, quick icons removed', () => {
  const button = html.slice(html.indexOf('id="directory-toggle"'), html.indexOf('</button>', html.indexOf('id="directory-toggle"')));
  assert.match(button, /aria-label="目录"/);
  assert.match(button, /<svg width="18" height="18" viewBox="0 0 18 18"/);
  for (const line of ['top', 'bottom']) {
    for (const state of ['open', 'close']) {
      assert.ok(button.includes(`id="globalnav-anim-menutrigger-bread-${line}-${state}"`));
    }
  }
  assert.ok(!html.includes('topbar-quick'));
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.ok(!css.includes('.topbar-quick'));
});

test('opening and closing the directory triggers the matching SMIL animations', () => {
  const begun = [];
  const ctx = vm.createContext({
    $: () => ({classList: {toggle() {}}, focus() {}, setAttribute() {}}),
    directoryToggle: {setAttribute() {}},
    document: {
      body: {classList: {toggle() {}}},
      getElementById: id => ({beginElement() {begun.push(id);}}),
    },
    window: {matchMedia: () => ({matches: true})},
  });
  vm.runInContext(showDir, ctx);
  ctx.showDirectory(true);
  assert.deepEqual(begun, [
    'globalnav-anim-menutrigger-bread-top-open',
    'globalnav-anim-menutrigger-bread-bottom-open',
  ]);
  ctx.showDirectory(false);
  assert.deepEqual(begun.slice(2), [
    'globalnav-anim-menutrigger-bread-top-close',
    'globalnav-anim-menutrigger-bread-bottom-close',
  ]);
});
