const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/activities.html', 'utf8');
const js = fs.readFileSync('static/activities.js', 'utf8');
const css = fs.readFileSync('static/activities.css', 'utf8');

test('registration count opens read-only roster; end-activity styled like delete', () => {
  // 报名人数可点击，只读查看报名清单。
  assert.match(js, /if \(label === '报名人数'\)/);
  assert.match(js, /dd\.className = 'meta-count-link';/);
  assert.match(js, /attendeesReadOnly = true; attendeesView = 'roster'; renderAttendees\(\); \$\('attendees-dialog'\)\.showModal\(\);/);
  assert.match(css, /\.meta-count-link\{cursor:pointer;/);
  // 只读模式：无操作列、隐藏添加与切换。
  assert.match(js, /let attendeesReadOnly = false;/);
  assert.match(js, /if \(!ro\) heads\.push\(element\('th', '操作', 'attendee-action-col'\)\);/);
  assert.match(js, /\$\('add-attendee-detail'\)\.closest\('\.attendees-actions'\)\.hidden = ro;/);
  assert.match(js, /if \(!ro\) row\.append\(attendeeActionsCell\(person, index\)\);/);
  // 报名清单按钮仍为可编辑视图。
  assert.match(js, /\$\('show-attendees'\)\.onclick = \(\) => \{ attendeesReadOnly = false;/);
  // 结束活动与删除活动同样式（danger）。
  assert.match(html, /<button id="end-activity" type="button" class="danger">结束活动<\/button>/);
});
