const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/activities.html', 'utf8');
const js = fs.readFileSync('static/activities.js', 'utf8');
const css = fs.readFileSync('static/activities.css', 'utf8');

test('activity form: save right-aligned, default time, next-Saturday button', () => {
  // 保存按钮居右。
  assert.match(css, /#activity-form \.form-actions \{ display: flex; justify-content: flex-end;/);
  // 新建默认时间 14:00-18:00。
  assert.match(js, /\(item\?\.time \|\| \(item \? '' : '14:00-18:00'\)\)\.split\('-'\)/);
  // 日期旁「下一个周六」按钮，每次点击向后推移一周。
  assert.ok(html.includes('id="next-saturday"'));
  assert.match(html, /class="date-with-btn"/);
  assert.match(js, /\$\('next-saturday'\)\.onclick/);
  assert.match(js, /let add = \(targetDay - base\.getDay\(\) \+ 7\) % 7;/);
  assert.match(js, /if \(add === 0\) add = 7;/);
});
