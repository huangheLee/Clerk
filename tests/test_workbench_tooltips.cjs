const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/index.html', 'utf8');

test('workbench toolbar buttons show hover tooltips', () => {
  const titles = {
    'workbench-add': '添加组件',
    'workbench-tidy': '调整卡片的位置：行对齐，列对齐',
    'workbench-adjust': '调整卡片的大小：宽度对齐，高度对齐',
    'workbench-center': '画布左右居中',
    'workbench-edit': '调整卡片的位置和样式',
  };
  for (const [id, title] of Object.entries(titles)) {
    const tag = html.slice(html.indexOf(`id="${id}"`), html.indexOf('>', html.indexOf(`id="${id}"`)));
    assert.ok(tag.includes(`title="${title}"`), `${id} missing title "${title}"`);
  }
});
