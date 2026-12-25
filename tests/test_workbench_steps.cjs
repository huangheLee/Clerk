const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const js = fs.readFileSync('static/workflow.js', 'utf8');
const css = fs.readFileSync('static/style.css', 'utf8');

test('horizontal-step zone puts the number inside the card title, no outer wrapper', () => {
  // 卡片构建接受序号参数，序号插入卡片头部标题左侧。
  assert.match(js, /function workbenchWidgetCard\(widget, inZone = false, stepNumber = null\)/);
  assert.match(js, /if \(stepNumber != null\) head\.append\(node\("span", "workbench-step-num", String\(stepNumber\)\)\);/);
  // 区块横向步骤直接渲染卡片，不再外包 li.workbench-step-card。
  assert.match(js, /const steps = node\("div", "workbench-steps workbench-card-steps"\);/);
  assert.match(js, /steps\.append\(workbenchWidgetCard\(child, true, index \+ 1\)\)/);
  assert.ok(!js.includes('node("li", "workbench-step workbench-step-card")'));
  // 箭头在卡片之间，卡片允许溢出以显示箭头。
  assert.match(css, /\.workbench-card-steps > \.workbench-step-card:not\(:last-child\)::after/);
  assert.match(css, /\.workbench-card-steps > \.workbench-step-card \{[^}]*overflow: visible;/);
});
