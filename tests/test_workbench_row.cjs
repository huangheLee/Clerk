const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/index.html', 'utf8');
const js = fs.readFileSync('static/workflow.js', 'utf8');
const css = fs.readFileSync('static/style.css', 'utf8');
const py = fs.readFileSync('document_routes.py', 'utf8');

test('zone row style: horizontal, no numbers, free per-card width', () => {
  assert.match(html, /<option value="row">横向排布<\/option>/);
  assert.match(py, /"grid", "steps", "row", "timeline", "links"/);
  // 渲染：row 分支横向排布子卡片，不传序号。
  assert.match(js, /const childRow = widget\.style === "row" && widget\.children\.length > 0;/);
  assert.match(js, /const row = node\("div", "workbench-card-row"\);/);
  assert.match(js, /widget\.children\.forEach\(\(child\) => row\.append\(workbenchWidgetCard\(child, true\)\)\);/);
  // 自由宽度：不统一 flex 拉伸。
  assert.match(css, /\.workbench-card-row > \.workbench-child \{ flex: 0 1 auto; width: auto;/);
  // 横向落点判定包含 row。
  assert.match(js, /workbench-zone-row/);
});
