const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/activities.js', 'utf8');
const block = source.slice(source.indexOf("if (new URLSearchParams"), source.indexOf('const $ ='));

function setup(parentWidth, ownWidth) {
  const main = {style: {}};
  const classes = new Set();
  let resize;
  const parent = {innerWidth: parentWidth, addEventListener: (event, fn) => {if (event === 'resize') resize = fn;}};
  const context = vm.createContext({
    URLSearchParams, location: {search: '?embed=1'}, innerWidth: ownWidth,
    window: {parent},
    document: {body: {classList: {add: name => classes.add(name)}},
      documentElement: {style: {}}, querySelector: selector => selector === 'main' ? main : null},
  });
  vm.runInContext(block, context);
  return {main, classes, context, resize: () => resize && resize()};
}

test('embedded padding follows the outer viewport, not the iframe width', () => {
  const {main, classes, context} = setup(1440, 860);
  assert.ok(classes.has('embedded'));
  // 外层 clamp(20px,3vw,36px) / clamp(16px,3vw,40px) 在 1440px 视口取上限。
  assert.equal(main.style.padding, '36px 40px 48px');
  // 外层已预留滚动条槽位，iframe 内不重复预留，避免内容宽度收窄。
  assert.equal(context.document.documentElement.style.scrollbarGutter, undefined);
});

test('parent resize keeps the group toolbar aligned with other menu pages', () => {
  const {main, context, resize} = setup(1440, 860);
  context.window.parent.innerWidth = 800;
  resize();
  assert.equal(main.style.padding, '24px 24px 48px');
  // 移动端与外层菜单页留白一致：≤780 用 16px 14px，≤480 用 16px 10px。
  context.window.parent.innerWidth = 500;
  resize();
  assert.equal(main.style.padding, '16px 14px 48px');
  context.window.parent.innerWidth = 390;
  resize();
  assert.equal(main.style.padding, '16px 10px 48px');
});

test('only activities-enabled groups render, packed left without placeholder gaps', () => {
  const render = source.slice(source.indexOf('function renderCategories()'), source.indexOf('function renderActivities('));
  const categories = {children: [], replaceChildren(...items) {this.children = items;}};
  const context = vm.createContext({
    state: {categories: [{id: 'b', name: '紫荆'}], category: {id: 'b'}},
    element: (tag, text, className) => {
      const button = {tag, textContent: text, className, classes: new Set(), attrs: {},
        classList: {add: name => button.classes.add(name)}, setAttribute(key, value) {button.attrs[key] = value;}};
      return button;
    },
    $: id => id === 'categories' ? categories : null,
    window: {}, location: {},
  });
  vm.runInContext(render, context);
  context.renderCategories();
  assert.equal(categories.children.length, 1);
  const [visible] = categories.children;
  assert.equal(visible.textContent, '紫荆');
  assert.equal(visible.attrs['aria-pressed'], 'true');
  assert.equal(typeof visible.onclick, 'function');
  assert.equal(visible.classes.size, 0);
  const css = fs.readFileSync('static/activities.css', 'utf8');
  assert.doesNotMatch(css, /group-tab-placeholder/);
});

test('embedded activities share the menu page width cap and button panel', () => {
  const css = fs.readFileSync('static/activities.css', 'utf8');
  // max-width:none 必须保留：基础 main 规则的 1080px 上限会把嵌入页收窄。
  assert.match(css, /body\.embedded main\{max-width:none;width:min\(100%,80rem\);margin:0 auto/);
  // 加号与分组管理同款：外层不再套边框盒子，按钮用 dictionary-group-create + SVG。
  assert.match(css, /\.toolbar-actions\{display:flex;align-items:center;justify-content:flex-end;gap:6px;margin-left:auto\}/);
  const html = fs.readFileSync('static/activities.html', 'utf8');
  assert.doesNotMatch(html, /id="new-category"/);
  assert.match(html, /<div class="toolbar-actions"[^>]*>\s*<button id="new-activity" class="new-activity dictionary-group-create"[^>]*aria-label="新增活动"[^>]*>\s*<svg/);
});

test('detail page poster and gallery images have no background, border, shadow, or filter', () => {
  const css = fs.readFileSync('static/activities.css', 'utf8');
  assert.match(css, /#detail-page \.detail-poster-block \.poster,#detail-page \.detail-galleries \.gallery img\{background:transparent;border:0;box-shadow:none;filter:none\}/);
});

// 列表页：图片单元格点击放大，其余整行点击进详情。
function setupRows(items) {
  const render = source.slice(source.indexOf('function renderActivities('), source.indexOf('function openPoster('));
  const create = (tag, text, className) => {
    const node = {tag, textContent: text, className: className || '', children: [], parent: null,
      append(...kids) {for (const kid of kids) {kid.parent = this; this.children.push(kid);}},
      closest(selector) {
        const parts = selector.split(',').map(part => part.trim());
        for (let current = this; current; current = current.parent) {
          const hit = parts.some(part => part.startsWith('.')
            ? current.className.split(/\s+/).includes(part.slice(1))
            : current.tag === part);
          if (hit) return current;
        }
        return null;
      }};
    return node;
  };
  const tbody = {rows: [], replaceChildren(...rows) {this.rows = rows;}};
  const empty = {};
  const opened = [];
  const context = vm.createContext({
    element: create, $: id => id === 'activities' ? tbody : empty,
    state: {category: {id: 'c1'}}, assetReadUrl: id => `url:${id}`, formatDate: value => value || '—',
    location: {hash: ''}, openPoster: id => opened.push(id),
  });
  vm.runInContext(render, context);
  context.renderActivities(items);
  const click = target => {
    const event = {target, stopped: false, stopPropagation() {this.stopped = true;}};
    for (let node = target; node; node = node.parent) {
      if (node.onclick) {node.onclick(event); if (event.stopped) break;}
    }
    return event;
  };
  return {tbody, context, opened, click};
}

test('clicking any non-image cell of an activity row opens its detail page', () => {
  const {tbody, context, click} = setupRows([{id: 'a1', title: '春日读书会', poster: 'p1', date: '2026-03-01'}]);
  const [row] = tbody.rows;
  const dateCell = row.children[2];
  click(dateCell);
  assert.equal(context.location.hash, 'activity=a1');
  // 行空白处点击同样进详情。
  context.location.hash = '';
  click(row);
  assert.equal(context.location.hash, 'activity=a1');
});

test('the title link keeps its own navigation instead of double-firing the row click', () => {
  const {tbody, context, click} = setupRows([{id: 'a1', title: '春日读书会', poster: 'p1'}]);
  const [row] = tbody.rows;
  const link = row.children[0].children[0];
  assert.equal(link.tag, 'a');
  assert.equal(link.href, '#activity=a1');
  click(link.children[0]); // strong 标题
  assert.equal(context.location.hash, '');
});

test('the whole image cell zooms the poster and never navigates', () => {
  const {tbody, context, opened, click} = setupRows([{id: 'a1', title: '春日读书会', poster: 'p1'}]);
  const [row] = tbody.rows;
  const posterCell = row.children[1];
  assert.equal(posterCell.className, 'poster-cell');
  const img = posterCell.children[0].children[0];
  assert.equal(img.tag, 'img');
  // 点图片、点单元格留白都放大，且不冒泡到行。
  for (const target of [img, posterCell.children[0], posterCell]) {
    const event = click(target);
    assert.ok(event.stopped);
    assert.equal(context.location.hash, '');
  }
  assert.deepEqual(opened, ['p1', 'p1', 'p1']);
  // 放大按钮保留：键盘回车可用。
  assert.equal(posterCell.children[0].tag, 'button');
  assert.equal(posterCell.children[0].type, 'button');
});

test('rows without a poster navigate from the placeholder cell too', () => {
  const {tbody, context, opened, click} = setupRows([{id: 'a2', title: '无海报活动', poster: null}]);
  const [row] = tbody.rows;
  const posterCell = row.children[1];
  assert.equal(posterCell.className, 'poster-empty');
  click(posterCell.children[0]); // “—” 占位
  assert.equal(context.location.hash, 'activity=a2');
  assert.deepEqual(opened, []);
});

test('list rows show pointer cursor and image cells keep zoom-in cursor', () => {
  const css = fs.readFileSync('static/activities.css', 'utf8');
  assert.match(css, /#activities tr\{cursor:pointer\}/);
  assert.match(css, /#activities tr:hover\{background:#f4f7f5\}/);
  assert.match(css, /\.poster-cell\{cursor:zoom-in\}/);
});

// 详情页：返回按钮移到原删除活动位置（顶部操作组末尾），删除活动移到页面最底部。
test('detail page swaps back into the heading and moves delete to the page bottom', () => {
  const html = fs.readFileSync('static/activities.html', 'utf8');
  const detail = html.slice(html.indexOf('<section id="detail-page"'), html.indexOf('<section id="edit-page"'));
  // 顶部不再有独立的返回链接。
  assert.ok(!html.includes('<a id="detail-back"'));
  // 返回按钮位于操作组末尾（原删除活动位置）。
  const heading = detail.slice(detail.indexOf('<div class="heading">'), detail.indexOf('</div></div>'));
  assert.ok(heading.includes('<button id="edit-activity" type="button">编辑</button><button id="detail-back" type="button">← 返回</button>'));
  assert.ok(!heading.includes('delete-activity'));
  // 删除活动独占页面最底部，且全页只出现一次。
  assert.equal(html.split('id="delete-activity"').length, 2);
  const danger = '<div class="detail-danger-zone"><button id="end-activity" type="button" class="button secondary">结束活动</button><button id="delete-activity" type="button" class="danger">删除活动</button></div>';
  assert.ok(detail.includes(danger));
  assert.ok(detail.indexOf('detail-galleries') < detail.indexOf('detail-danger-zone'));
  assert.ok(detail.trimEnd().endsWith(danger + '\n  </section>'));
  const css = fs.readFileSync('static/activities.css', 'utf8');
  assert.match(css, /\.detail-danger-zone\{display:flex;justify-content:flex-end;gap:12px;margin-top:28px;padding-top:18px;border-top:1px solid #e9eeeb\}/);
});

test('detail back button returns to the activity category and delete still confirms', async () => {
  const handlers = source.slice(source.indexOf("$('new-activity').onclick"), source.indexOf("$('show-attendees').onclick"));
  assert.ok(!source.includes("$('detail-back').href"));
  const buttons = {};
  const calls = [];
  const context = vm.createContext({
    $: id => buttons[id] ||= {},
    state: {activity: {id: 'a1', category_id: 'c1', title: '春日读书会'}},
    location: {hash: ''},
    confirm: () => true,
    api: async (path, options) => {calls.push([path, options?.method]); return {};},
    notice() {}, renderDetail() {},
  });
  vm.runInContext(handlers, context);
  buttons['detail-back'].onclick();
  assert.equal(context.location.hash, 'category=c1');
  context.location.hash = '';
  await buttons['delete-activity'].onclick();
  assert.deepEqual(calls, [['/api/activities/a1', 'DELETE']]);
  assert.equal(context.location.hash, 'category=c1');
});
