const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const css = fs.readFileSync('static/style.css', 'utf8');

test('file center and workbench toolbars use two columns so group tabs are not squeezed', () => {
  // 三栏网格的空 400px 中列会把分组标签挤成半截；文件中心/工作台须用两栏。
  assert.match(css, /\.dictionary-toolbar\.file-center-toolbar,\s*\.dictionary-toolbar\.workbench-toolbar \{ grid-template-columns: minmax\(0, 1fr\) auto;/);
  assert.match(css, /\.file-center-toolbar \.dictionary-group-nav,\s*\.workbench-toolbar \.dictionary-group-nav \{ grid-column: 1; grid-row: 1; justify-self: stretch; \}/);
  assert.match(css, /\.file-center-toolbar \.file-center-filters \{ display: flex; grid-column: 2; grid-row: 1; justify-self: end; width: max-content; \}/);
});
