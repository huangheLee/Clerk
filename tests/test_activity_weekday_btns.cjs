const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/activities.html', 'utf8');
const js = fs.readFileSync('static/activities.js', 'utf8');
const css = fs.readFileSync('static/activities.css', 'utf8');

test('activity date has stacked next-Saturday and next-Sunday buttons', () => {
  assert.ok(html.includes('id="next-saturday"'));
  assert.ok(html.includes('id="next-sunday"'));
  assert.ok(html.includes('class="date-btns"'));
  assert.match(css, /#activity-form \.date-btns \{ display: flex; flex-direction: column;/);
  assert.match(js, /const jumpToWeekday = targetDay =>/);
  assert.match(js, /\$\('next-saturday'\)\.onclick = \(\) => jumpToWeekday\(6\);/);
  assert.match(js, /\$\('next-sunday'\)\.onclick = \(\) => jumpToWeekday\(0\);/);
});
