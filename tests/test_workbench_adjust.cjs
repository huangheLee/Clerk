const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/index.html', 'utf8');
const js = fs.readFileSync('static/workflow.js', 'utf8');

test('workbench adjust button normalizes gaps and aligns similar sizes', () => {
  // 按钮位于「对齐」右侧。
  const tidy = html.indexOf('id="workbench-tidy"');
  const adjust = html.indexOf('id="workbench-adjust"');
  assert.ok(tidy >= 0 && adjust > tidy);
  // 间距：上下 1 格(10)、左右 2 格(20)；相近阈值 10 格(100)。
  assert.match(js, /const HGAP = 20, VGAP = 10, TOL = 100;/);
  assert.match(js, /\$\("workbench-adjust"\)\.onclick/);
  // 行内对齐高度、列内对齐宽度，内容裁切时改向大的一方。
  assert.match(js, /const target = fitsSize\(row\.items, "height", min\) \? min : max;/);
  assert.match(js, /const target = fitsSize\(col\.items, "width", min\) \? min : max;/);
  // 行内横向排布、行间纵向堆叠。
  assert.match(js, /cursorX \+= it\.w \+ HGAP;/);
  assert.match(js, /cursorY \+= row\.height \+ VGAP;/);
});
