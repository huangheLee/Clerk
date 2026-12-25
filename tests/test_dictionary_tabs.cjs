const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/index.html', 'utf8');
const js = fs.readFileSync('static/workflow.js', 'utf8');
const css = fs.readFileSync('static/style.css', 'utf8');

test('group management defaults to basic-info tab with hover hints, no description row', () => {
  // 默认选中基础信息（config-tab），专有名词不再默认选中。
  assert.match(html, /<button id="config-tab"[^>]*aria-selected="true"/);
  assert.match(html, /<button id="groups-tab"[^>]*aria-selected="false"/);
  assert.match(js, /selectDictionaryTab\("config"\);/);
  // 提示改为悬浮 title，移除 tab 组下方说明行。
  assert.match(html, /<button id="config-tab"[^>]*title="[^"]+"/);
  assert.match(js, /tab\.title = dictionaryTabDescriptions\[name\]/);
  assert.ok(!html.includes('id="dictionary-tab-desc"'));
  assert.ok(!js.includes('$("dictionary-tab-desc")'));
  assert.ok(!css.includes('.dictionary-tab-desc'));
  // 数据加载后填充基础信息表单。
  assert.match(js, /if \(\$\("config-tab"\)\.getAttribute\("aria-selected"\) === "true"\) renderGroupConfig\(\);/);
});
