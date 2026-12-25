const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/activities.html', 'utf8');
const js = fs.readFileSync('static/activities.js', 'utf8');
const css = fs.readFileSync('static/activities.css', 'utf8');

test('activity form: group name in header, no category field, 4-digit year, drag-drop assets', () => {
  const editPage = html.slice(html.indexOf('id="edit-page"'), html.indexOf('</section>', html.indexOf('id="edit-page"')));
  // 类别字段移除，标题行居中显示分组名。
  assert.ok(!editPage.includes('id="edit-category"'));
  assert.ok(editPage.includes('id="edit-category-name"'));
  assert.match(js, /\$\('edit-category-name'\)\.textContent/);
  assert.match(css, /\.edit-head \{ display: grid; grid-template-columns: 1fr auto 1fr;/);
  assert.match(css, /\.edit-category-name \{ justify-self: center;/);
  // 日期年份限 4 位。
  assert.match(html, /id="edit-date" type="date" min="1000-01-01" max="9999-12-31"/);
  assert.match(js, /match\[1\]\.length > 4/);
  // 拖拽上传组件。
  for (const kind of ['poster', 'photos', 'videos']) {
    assert.ok(editPage.includes(`id="${kind}-drop" data-kind="${kind}"`));
  }
  assert.match(js, /drop\.ondrop = event => \{ event\.preventDefault\(\); drop\.classList\.remove\('dragover'\); handleFiles\(kind, event\.dataTransfer\.files\); \};/);
  assert.match(css, /\.asset-drop\.dragover/);
  // 保存沿用当前分组。
  assert.match(js, /category_id: state\.editing\?\.category_id \|\| state\.category\?\.id/);
});
