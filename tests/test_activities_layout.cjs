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
