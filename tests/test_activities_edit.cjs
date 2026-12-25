const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/activities.html', 'utf8');
const js = fs.readFileSync('static/activities.js', 'utf8');
const css = fs.readFileSync('static/activities.css', 'utf8');

test('new-activity page: back button top-right, optimized inputs, no registration list', () => {
  // 标题与返回按钮同一行（edit-head），返回居右。
  const head = html.slice(html.indexOf('class="edit-head"'), html.indexOf('</div>', html.indexOf('class="edit-head"')));
  assert.ok(head.indexOf('id="edit-title"') < head.indexOf('id="edit-back"'));
  assert.match(css, /\.edit-head \{ display: flex; align-items: center; justify-content: space-between;/);
  // 移除报名清单与添加报名人。
  const editPage = html.slice(html.indexOf('id="edit-page"'), html.indexOf('</section>', html.indexOf('id="edit-page"')));
  assert.ok(!editPage.includes('id="add-attendee"'));
  assert.ok(!editPage.includes('id="attendee-editor"'));
  assert.ok(!editPage.includes('报名清单'));
  assert.ok(!js.includes("$('add-attendee').onclick"));
  // 保存时保留原有报名人。
  assert.match(js, /const attendees = state\.editing\?\.attendees \|\| \[\];/);
  // 输入组件优化：聚焦反馈、文件按钮化、下拉箭头。
  assert.match(css, /#activity-form input:not\(\[type=file\]\):focus/);
  assert.match(css, /#activity-form input\[type=file\]::file-selector-button/);
  assert.match(css, /#activity-form select \{[^}]*appearance: none;/);
});
