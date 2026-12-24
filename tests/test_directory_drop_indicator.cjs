const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/workflow.js', 'utf8');
const code = source.slice(source.indexOf('function ancestorRow('), source.indexOf('function endDrag('));

// 伪造目录树：li/row 结构与 renderDirectory 生成的一致（row + 嵌套 ul.directory-list）。
function setup() {
  const rows = [];
  function add(id, depth, parentLi, titleOffset = 32) {
    const li = {parentElement: parentLi || null, list: null,
      querySelector(sel) {
        if (sel === ':scope > .directory-row') return this.row;
        if (sel === ':scope > .directory-list') return this.list;
        return null;
      },
      closest(sel) {return sel === 'li' ? this : null;}};
    const top = rows.length * 36;
    const row = {dataset: {id, depth: String(depth)},
      style: {props: {}, setProperty(k, v) {this.props[k] = v;}, removeProperty(k) {delete this.props[k];}},
      getBoundingClientRect: () => ({left: depth * 18, top, height: 36, width: 240}),
      querySelector: sel => sel === '.directory-name' ? {getBoundingClientRect: () => ({left: depth * 18 + titleOffset})} : null,
      parentElement: li, closest: sel => (sel === 'li' ? li : null)};
    li.row = row;
    if (parentLi) {
      if (!parentLi.list) parentLi.list = {hidden: false, lastElementChild: li};
      else parentLi.list.lastElementChild = li;
    }
    rows.push(row);
    return li;
  }
  const ctx = vm.createContext({TREE_INDENT: 18, dragging: {contains: () => false}, dropRow: null, dropIntent: null});
  vm.runInContext(code, ctx);
  return {add, ctx};
}

// 光标在标题文字上（行首右侧 60px），纵向中部 → 成为子文档：整行一圈阴影。
test('hovering the middle band marks the row as inside', () => {
  const {add, ctx} = setup();
  const row = add('root', 0).row;
  const b = row.getBoundingClientRect();
  ctx.previewDrop(row, b.left + 60, b.top + 18);
  assert.equal(row.dataset.drop, 'inside');
  assert.equal(ctx.dropRow, row);
  assert.deepEqual({...ctx.dropIntent}, {id: 'root', placement: 'inside'});
});

test('top and bottom bands over the title sort as siblings', () => {
  const {add, ctx} = setup();
  const row = add('root', 0).row;
  const b = row.getBoundingClientRect();
  ctx.previewDrop(row, b.left + 60, b.top + 2);
  assert.equal(row.dataset.drop, 'before');
  assert.equal(row.style.props['--drop-shift'], '32px');
  assert.deepEqual({...ctx.dropIntent}, {id: 'root', placement: 'before'});
  ctx.previewDrop(row, b.left + 60, b.top + 34);
  assert.equal(row.dataset.drop, 'after');
  assert.equal(row.style.props['--drop-shift'], '32px');
  assert.deepEqual({...ctx.dropIntent}, {id: 'root', placement: 'after'});
});

test('sibling shadow starts at the target title, including a parent with descendants', () => {
  const {add, ctx} = setup();
  const parent = add('parent', 0, null, 40);
  const child = add('child', 1, parent).row;
  const bounds = parent.row.getBoundingClientRect();
  ctx.previewDrop(parent.row, bounds.left + 60, bounds.top + 2);
  assert.equal(parent.row.style.props['--drop-shift'], '40px');
  ctx.previewDrop(parent.row, bounds.left + 60, bounds.top + 34);
  assert.equal(child.dataset.drop, 'after');
  assert.equal(child.style.props['--drop-shift'], '22px');
  assert.deepEqual({...ctx.dropIntent}, {id: 'parent', placement: 'after'});
});

// 需求 4：最后一个子文档下方，左右移动切换「与目标对齐/与父级对齐」两种阴影。
test('below the last child, moving left outdents the line while it stays below the target', () => {
  const {add, ctx} = setup();
  const root = add('root', 0);
  const parent = add('parent', 1, root);
  add('a', 2, parent);
  const b = add('b', 2, parent).row;
  const bounds = b.getBoundingClientRect();
  const y = bounds.top + 34;
  // 光标在标题上：与目标对齐，作为目标的兄弟文档。
  ctx.previewDrop(b, bounds.left + 60, y);
  assert.equal(b.dataset.drop, 'after');
  assert.deepEqual({...ctx.dropIntent}, {id: 'b', placement: 'after'});
  assert.equal(b.style.props['--drop-shift'], '32px');
  // 左移到行首缩进区：线仍在目标下方，但缩进对齐父级，作为父级的兄弟文档。
  ctx.previewDrop(b, bounds.left + 5, y);
  assert.equal(b.dataset.drop, 'after');
  assert.equal(ctx.dropRow, b);
  assert.deepEqual({...ctx.dropIntent}, {id: 'parent', placement: 'after'});
  assert.equal(b.style.props['--drop-shift'], '14px');
  // 继续左移：提升到根级同级。
  ctx.previewDrop(b, bounds.left - 13, y);
  assert.deepEqual({...ctx.dropIntent}, {id: 'root', placement: 'after'});
  assert.equal(b.style.props['--drop-shift'], '-4px');
  // 移回右侧：恢复目标层级，外提缩进清除。
  ctx.previewDrop(b, bounds.left + 60, y);
  assert.deepEqual({...ctx.dropIntent}, {id: 'b', placement: 'after'});
  assert.equal(b.style.props['--drop-shift'], '32px');
});

test('before band outdent anchors the line above the ancestor row', () => {
  const {add, ctx} = setup();
  const root = add('root', 0);
  const parent = add('parent', 1, root);
  const a = add('a', 2, parent).row;
  const b = a.getBoundingClientRect();
  ctx.previewDrop(a, b.left + 5, b.top + 2);
  assert.equal(parent.row.dataset.drop, 'before');
  assert.equal(a.dataset.drop, undefined);
  assert.deepEqual({...ctx.dropIntent}, {id: 'parent', placement: 'before'});
  assert.equal(parent.row.style.props['--drop-shift'], '32px');
});

// 「after」落在整棵子树之后：指示线画在子树最后一个可见行下方，缩进对齐目标层级。
test('after an expanded parent anchors below its last visible descendant', () => {
  const {add, ctx} = setup();
  const root = add('root', 0);
  const parent = add('parent', 1, root);
  add('a', 2, parent);
  const last = add('b', 2, parent).row;
  const b = parent.row.getBoundingClientRect();
  ctx.previewDrop(parent.row, b.left + 60, b.top + 34);
  assert.equal(last.dataset.drop, 'after');
  assert.equal(parent.row.dataset.drop, undefined);
  assert.deepEqual({...ctx.dropIntent}, {id: 'parent', placement: 'after'});
  assert.equal(last.style.props['--drop-shift'], '14px');
  // 折叠后子树不可见：线回到父行下方。
  parent.list.hidden = true;
  ctx.previewDrop(parent.row, b.left + 60, b.top + 34);
  assert.equal(last.dataset.drop, undefined);
  assert.equal(parent.row.dataset.drop, 'after');
  assert.equal(parent.row.style.props['--drop-shift'], '32px');
});

test('the hierarchy examples place sibling lines at the chosen relationship', () => {
  const {add, ctx} = setup();
  const root = add('root', 0);
  const first = add('first', 1, root);
  add('grandchild-a', 2, first);
  add('grandchild-b', 2, first);
  const second = add('second', 1, root);
  add('grandchild-c', 2, second);
  const last = add('grandchild-d', 2, second).row;
  const top = first.row.getBoundingClientRect();
  ctx.previewDrop(first.row, top.left + 60, top.top + 2);
  assert.equal(first.row.dataset.drop, 'before');
  assert.deepEqual({...ctx.dropIntent}, {id: 'first', placement: 'before'});
  const middle = second.row.getBoundingClientRect();
  ctx.previewDrop(second.row, middle.left + 60, middle.top + 2);
  assert.equal(second.row.dataset.drop, 'before');
  assert.deepEqual({...ctx.dropIntent}, {id: 'second', placement: 'before'});
  ctx.previewDrop(second.row, middle.left + 60, middle.top + 34);
  assert.equal(last.dataset.drop, 'after');
  assert.equal(last.style.props['--drop-shift'], '14px');
  assert.deepEqual({...ctx.dropIntent}, {id: 'second', placement: 'after'});
  // 同一物理位置向左移，整棵父文档之后的线应与根级对齐。
  ctx.previewDrop(second.row, middle.left + 5, middle.top + 34);
  assert.equal(last.dataset.drop, 'after');
  assert.equal(last.style.props['--drop-shift'], '-4px');
  assert.deepEqual({...ctx.dropIntent}, {id: 'root', placement: 'after'});
});

test('outdenting keeps the row under the pointer when x enters the indent', () => {
  const {add, ctx} = setup();
  const root = add('root', 0);
  const parent = add('parent', 1, root);
  const child = add('child', 2, parent).row;
  const bounds = child.getBoundingClientRect();
  ctx.directory = {getBoundingClientRect: () => ({left: 0, right: 300, top: 0, bottom: 300})};
  ctx.document = {elementFromPoint(x, y) {
    assert.equal(x, 276);
    assert.equal(y, bounds.top + 34);
    return {closest: () => child};
  }};
  const x = bounds.left - 13;
  const row = ctx.rowAtPoint(x, bounds.top + 34);
  assert.equal(row, child);
  ctx.previewDrop(row, x, bounds.top + 34);
  assert.deepEqual({...ctx.dropIntent}, {id: 'root', placement: 'after'});
  assert.equal(child.dataset.drop, 'after');
  assert.equal(child.style.props['--drop-shift'], '-4px');
});

test('hovering the dragged subtree clears the indicator and drops nothing', () => {
  const {add, ctx} = setup();
  const root = add('root', 0);
  const child = add('child', 1, root).row;
  const b = root.row.getBoundingClientRect();
  ctx.previewDrop(root.row, b.left + 60, b.top + 18);
  assert.equal(root.row.dataset.drop, 'inside');
  ctx.dragging = {contains: row => row === child};
  const c = child.getBoundingClientRect();
  ctx.previewDrop(child, c.left + 60, c.top + 18);
  assert.equal(root.row.dataset.drop, undefined);
  assert.equal(child.dataset.drop, undefined);
  assert.equal(ctx.dropRow, null);
  assert.equal(ctx.dropIntent, null);
});

test('both platforms share the ring and shadow-line indicators', () => {
  const css = fs.readFileSync('static/style.css', 'utf8');
  // 子文档落点：仅目标链接有一圈阴影，展开图标在链接外。
  assert.match(css, /\.directory-row\[data-drop="inside"\] \.directory-link \{[^}]*box-shadow: inset 0 0 0 2px var\(--green\), 0 2px 10px rgba\(20, 98, 79, \.35\);/);
  assert.ok(!css.includes('.directory-row[data-drop="inside"] {'));
  // 上/下插入：带阴影横线，左缘可按层级外提。
  assert.ok(css.includes('left: var(--drop-shift, 0px);'));
  assert.ok(css.includes('.directory-row[data-drop="before"]::before { top: -2px; }'));
  assert.ok(css.includes('.directory-row[data-drop="after"]::after { bottom: -2px; }'));
  // 移动端旧的「inside 画底线」覆盖已移除。
  assert.ok(!css.includes('.directory-row[data-drop="inside"]::after'));
});
