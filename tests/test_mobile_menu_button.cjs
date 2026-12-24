const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync('static/index.html', 'utf8');
const wf = fs.readFileSync('static/workflow.js', 'utf8');
const showDir = wf.slice(wf.indexOf('function showDirectory('), wf.indexOf('directoryToggle.onclick'));

test('the directory toggle is the animated hamburger placed after the icon nav', () => {
  const button = html.slice(html.indexOf('id="directory-toggle"'), html.indexOf('</button>', html.indexOf('id="directory-toggle"')));
  assert.match(button, /aria-label="目录"/);
  assert.match(button, /<svg width="18" height="18" viewBox="0 0 18 18"/);
  for (const line of ['top', 'bottom']) {
    for (const state of ['open', 'close']) {
      assert.ok(button.includes(`id="globalnav-anim-menutrigger-bread-${line}-${state}"`));
    }
  }
  // 图标导航：工作台/分组管理/线下活动/音频转录/文件中心，目录汉堡在末尾；无视频剪辑/内容发布。
  const nav = html.slice(html.indexOf('id="topbar-quick"'), html.indexOf('</nav>', html.indexOf('id="topbar-quick"')));
  const order = [...nav.matchAll(/data-nav="(\w+)"/g)].map(match => match[1]);
  assert.deepEqual(order, ['library', 'dictionary', 'activities', 'history', 'documents']);
  assert.ok(!nav.includes('freecut'));
  assert.ok(!nav.includes('publish.zijing'));
  assert.ok(html.indexOf('id="topbar-quick"') < html.indexOf('id="directory-toggle"'));
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.ok(css.includes('.topbar-quick { display: none; }'));
  assert.ok(css.includes('.topbar-quick-link[aria-current="page"]'));
});

test('mobile drawer head shows the avatar and an X close button, brand row hidden', () => {
  const head = html.slice(html.indexOf('class="mobile-directory-head"'), html.indexOf('</div>', html.indexOf('class="mobile-directory-head"')));
  assert.ok(!head.includes('选择页面'));
  assert.ok(head.includes('id="directory-avatar-mobile"'));
  assert.ok(head.includes('id="mobile-avatar-image"'));
  const close = head.slice(head.indexOf('id="directory-close"'));
  assert.match(close, /points="3.5 3.5, 15 15"/);
  assert.match(close, /points="3.5 15, 15 3.5"/);
  assert.ok(!close.includes('>关闭</button>'));
  const css = fs.readFileSync('static/style.css', 'utf8');
  const mobile = css.slice(css.lastIndexOf('@media (max-width: 780px)'));
  assert.ok(mobile.includes('.directory-brand { display: none; }'));
  assert.ok(mobile.includes('.directory-rules-link, .directory-heading .directory-rules-link { font-size: 16px; }'));
  assert.ok(mobile.includes('.document-directory .directory-link { font-size: 15px; }'));
  assert.ok(mobile.includes('margin-inline-end: auto;'));
  // 桌面品牌行与头像保留。
  assert.ok(html.includes('directory-brand-name'));
  assert.ok(html.includes('id="directory-avatar"'));
  const profile = fs.readFileSync('static/profile.js', 'utf8');
  assert.ok(profile.includes('directory-avatar-mobile'));
  assert.ok(profile.includes('mobile-avatar-image'));
});

test('mobile menu toolbars share a stable 50px first row and centered workbench actions', () => {
  const css = fs.readFileSync('static/style.css', 'utf8');
  const mobile = css.slice(css.lastIndexOf('@media (max-width: 780px)'));
  assert.ok(mobile.includes('gap: 8px; width: 100%; min-height: 50px;'));
  assert.ok(mobile.includes('.dictionary-toolbar .dictionary-group-nav { flex: 1 1 100%; width: 100%; min-width: 0; height: 50px; }'));
  assert.ok(mobile.includes('#history .card-heading { min-height: 50px; margin-bottom: 8px; }'));
  assert.ok(mobile.includes('.workbench-toolbar .workbench-actions { justify-content: center; }'));
  assert.ok(mobile.includes('.directory-row[data-drop="before"] { box-shadow: inset 0 3px var(--green); }'));
  assert.ok(css.includes('.drag-ghost { position: fixed; z-index: 40; pointer-events: none;'));
  const act = fs.readFileSync('static/activities.css', 'utf8');
  assert.ok(act.includes('#category-toolbar { flex-wrap: nowrap; width: 100%; min-height: 50px; }'));
});

test('workbench and publish use the new house and document-up icons on both platforms', () => {
  const library = html.slice(html.indexOf('id="directory-library-link"'), html.indexOf('</a>', html.indexOf('id="directory-library-link"')));
  assert.ok(library.includes('M2 11L12 3L22 11M5 9V21H19V9'));
  assert.ok(library.includes('M10 16H14'));
  const publish = html.slice(html.indexOf('id="unified-publish-link"'), html.indexOf('</a>', html.indexOf('id="unified-publish-link"')));
  assert.ok(publish.includes('M17 22V12m-4 4 4-4 4 4'));
  assert.ok(publish.includes('M8 12h5M8 16h3'));
  const nav = html.slice(html.indexOf('id="topbar-quick"'), html.indexOf('</nav>', html.indexOf('id="topbar-quick"')));
  assert.ok(nav.includes('M2 11L12 3L22 11M5 9V21H19V9'));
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
