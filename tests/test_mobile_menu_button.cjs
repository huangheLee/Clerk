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
  const head = html.slice(html.indexOf('class="mobile-directory-head"'), html.indexOf('id="document-directory"'));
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
  // 头像右侧显示昵称。
  assert.ok(head.includes('id="mobile-nickname"'));
  assert.ok(head.indexOf('id="directory-avatar-mobile"') < head.indexOf('id="mobile-nickname"'));
  // 桌面品牌行与头像保留。
  assert.ok(html.includes('directory-brand-name'));
  assert.ok(html.includes('id="directory-avatar"'));
  const profile = fs.readFileSync('static/profile.js', 'utf8');
  assert.ok(profile.includes('directory-avatar-mobile'));
  assert.ok(profile.includes('mobile-avatar-image'));
  assert.ok(profile.includes('$("mobile-nickname").textContent = data.nickname'));
});

test('profile dialog separates read-only account from nickname and allows password change', () => {
  const dialog = html.slice(html.indexOf('id="profile-dialog"'), html.indexOf('</dialog>', html.indexOf('id="profile-dialog"')));
  const account = dialog.slice(dialog.indexOf('class="profile-account"'), dialog.indexOf('</div>', dialog.indexOf('class="profile-account"')));
  assert.ok(account.includes('id="profile-username"'));
  assert.ok(!account.includes('<input'));
  assert.ok(dialog.includes('for="profile-nickname"'));
  for (const id of ['profile-password-current', 'profile-password-new', 'profile-password-confirm', 'profile-password-save']) {
    assert.ok(dialog.includes(`id="${id}"`));
  }
  const css = fs.readFileSync('static/profile.css', 'utf8');
  assert.match(css, /#profile-close \{[^}]*outline: none/);
  assert.ok(css.includes('#profile-close:focus, #profile-close:focus-visible, #profile-close:hover { outline: none;'));
  const profile = fs.readFileSync('static/profile.js', 'utf8');
  assert.ok(profile.includes('/api/profile/password'));
  assert.ok(profile.includes('current_password'));
});

test('file center previews carry a delete button and documents use the globe icon', () => {
  const dialog = html.slice(html.indexOf('id="task-preview-dialog"'), html.indexOf('</dialog>', html.indexOf('id="task-preview-dialog"')));
  assert.ok(dialog.includes('id="task-preview-delete"'));
  assert.ok(dialog.indexOf('id="task-preview-delete"') < dialog.indexOf('id="task-preview-close"'));
  // 打开时焦点落在弹窗本身，删除按钮不出现自动聚焦描边。
  assert.ok(html.includes('id="task-preview-dialog" aria-labelledby="task-preview-title" tabindex="-1"'));
  const app = fs.readFileSync('static/app.js', 'utf8');
  assert.ok(app.includes('taskPreviewDialog.focus()'));
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.ok(css.includes('#task-preview-dialog:focus { outline: none; }'));
  assert.ok(app.includes('async function openMediaPreview(job, index, name, deletable = false)'));
  assert.ok(app.includes('async function openTextPreview(job, position, name, deletable = false)'));
  assert.ok(app.includes('window.refreshFileCenter?.()'));
  const wf = fs.readFileSync('static/workflow.js', 'utf8');
  assert.ok(wf.includes('window.openMediaPreview({id: file.job_id}, index, file.name, true)'));
  assert.ok(wf.includes('window.openTextPreview({id: file.job_id}, index, file.name, true)'));
  assert.ok(wf.includes('window.refreshFileCenter = () => loadFileCenter()'));
  // 图片在弹窗内预览（不新开页面），且无删除按钮。
  assert.ok(app.includes('async function openImagePreview(url, name)'));
  assert.ok(app.includes('setPreviewDelete(null, name, false)'));
  assert.ok(wf.includes('window.openImagePreview(file.url, file.name)'));
  const css2 = fs.readFileSync('static/style.css', 'utf8');
  assert.ok(css2.includes('.task-preview-body img { display: block; max-width: 100%; max-height: 70dvh;'));
  // 文档图标为多元素 SVG（文档 + 地球标记）。
  assert.ok(wf.includes('fileTypeShapes'));
  assert.ok(wf.includes('M13 21H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h9l5 5v4'));
  assert.ok(wf.includes('["circle", {cx: "17.5", cy: "17.5", r: "4.5"}]'));
  assert.ok(wf.includes('["ellipse", {cx: "17.5", cy: "17.5", rx: "2", ry: "4.5"}]'));
});

test('confirming a file-center preview delete closes the preview and refreshes the list', async () => {
  const app = fs.readFileSync('static/app.js', 'utf8');
  const flow = app.slice(app.indexOf('// 删除任务使用自定义确认弹窗'), app.indexOf('function taskMediaRow('));
  const elements = {};
  const calls = [];
  const state = {refreshed: false};
  const el = id => elements[id] ||= {
    open: false, textContent: '', disabled: false, hidden: false,
    showModal() {this.open = true;}, close() {this.open = false;},
  };
  const ctx = vm.createContext({
    $: el,
    taskPreviewDialog: el('task-preview-dialog'),
    visibleJob: {id: 'j1', items: [{name: 'task.wav'}]},
    previewDelete: {job: {id: 'j2'}, name: 'file.wav'},
    api: async (path, options) => {calls.push([path, options?.method]); return {};},
    historyKey: 'history', readHistory: () => [], localStorage: {setItem() {}},
    message() {}, location: {hash: ''},
    window: {refreshFileCenter: () => {state.refreshed = true;}},
  });
  vm.runInContext(flow, ctx);
  // 文件中心预览删除：确认后预览弹窗关闭、列表刷新、不跳转。
  elements['task-preview-delete'].onclick();
  assert.equal(elements['delete-task-dialog'].open, true);
  assert.match(elements['delete-task-message'].textContent, /file\.wav/);
  await elements['delete-task-confirm'].onclick();
  assert.deepEqual(calls, [['/api/jobs/j2', 'DELETE']]);
  assert.equal(elements['delete-task-dialog'].open, false);
  assert.equal(elements['task-preview-dialog'].open, false);
  assert.equal(state.refreshed, true);
  assert.equal(ctx.location.hash, '');
  // 任务详情页删除：仍跳转历史页。
  elements['delete-task'].onclick();
  await elements['delete-task-confirm'].onclick();
  assert.deepEqual(calls[1], ['/api/jobs/j1', 'DELETE']);
  assert.equal(ctx.location.hash, 'history');
});

test('mobile workbench actions hug their buttons', () => {
  const css = fs.readFileSync('static/style.css', 'utf8');
  const mobile = css.slice(css.lastIndexOf('@media (max-width: 780px)'));
  assert.ok(mobile.includes('.workbench-toolbar .workbench-actions { flex: 0 1 auto; width: max-content; max-width: 100%; margin-inline: auto; justify-content: center; flex-wrap: nowrap; }'));
  // 目录拖动落点指示已统一到基础样式（见 test_directory_drop_indicator.cjs），移动端不再单独覆盖。
  assert.ok(!mobile.includes('.directory-row[data-drop'));
  // 外链标记固定显示（PC 与移动端）。
  assert.match(css, /\.directory-rules-link \.directory-external-mark \{[^}]*opacity: 1/);
});

test('mobile document info sits to the left of the action buttons on the second line', () => {
  const css = fs.readFileSync('static/style.css', 'utf8');
  const mobile = css.slice(css.lastIndexOf('@media (max-width: 780px)'));
  assert.ok(css.includes('.document-top-navigation, .document-top-main { display: contents; }'));
  assert.ok(mobile.includes('.document-page .document-top-navigation, .document-page .document-top-main { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; }'));
  assert.ok(mobile.includes('.document-top-info { flex: 1 1 0; text-align: start; }'));
  assert.ok(mobile.includes('.document-top-actions { flex: 0 0 auto; min-width: 0; flex-wrap: nowrap;'));
  const navigation = html.slice(html.indexOf('class="document-top-navigation"'), html.indexOf('class="document-top-main"'));
  const main = html.slice(html.indexOf('class="document-top-main"'), html.indexOf('id="document-fields"'));
  assert.ok(navigation.includes('id="topbar-quick"'));
  assert.ok(navigation.includes('id="directory-toggle"'));
  assert.ok(main.indexOf('id="document-top-title"') < main.indexOf('id="document-top-actions"'));
  assert.ok(main.includes('id="document-top-saved"'));
});

test('mobile menu toolbars share a stable 50px first row and centered workbench actions', () => {
  const css = fs.readFileSync('static/style.css', 'utf8');
  const mobile = css.slice(css.lastIndexOf('@media (max-width: 780px)'));
  assert.ok(mobile.includes('gap: 8px; width: 100%; min-height: 50px;'));
  assert.ok(mobile.includes('.dictionary-toolbar .dictionary-group-nav { flex: 1 1 100%; width: 100%; min-width: 0; height: 50px; }'));
  assert.ok(mobile.includes('#history .card-heading { min-height: 50px; margin-bottom: 8px; }'));
  assert.ok(mobile.includes('.workbench-toolbar .workbench-actions { flex: 0 1 auto; width: max-content; max-width: 100%; margin-inline: auto; justify-content: center; flex-wrap: nowrap; }'));
  assert.ok(css.includes('.directory-row.drag-ghost { position: fixed; z-index: 40; pointer-events: none;'));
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
