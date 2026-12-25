const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/activities.html', 'utf8');
const css = fs.readFileSync('static/activities.css', 'utf8');

test('activity form: poster right of fields bottom-aligned, media row wraps, save on own row', () => {
  const form = html.slice(html.indexOf('id="activity-form"'), html.indexOf('</form>', html.indexOf('id="activity-form"')));
  // 海报在输入框右侧（form-main 两栏），下边沿对齐。
  assert.ok(form.indexOf('class="form-main"') < form.indexOf('class="form-fields"'));
  assert.ok(form.indexOf('class="poster-field"') > form.indexOf('id="edit-copy"'));
  assert.match(css, /\.form-main \{ display: grid; grid-template-columns: minmax\(0, 1\.55fr\) minmax\(0, 1fr\); gap: 24px; align-items: end; \}/);
  assert.match(css, /#activity-form \.poster-field \{ align-self: stretch;/);
  // 现场照片更名为照片。
  assert.ok(!form.includes('现场照片'));
  assert.ok(form.includes('<label>照片'));
  // 照片、视频同一行可换行；保存按钮单独成行居右。
  const media = form.slice(form.indexOf('class="form-media-row"'), form.indexOf('class="form-actions"'));
  assert.ok(media.indexOf('id="photos-drop"') < media.indexOf('id="videos-drop"'));
  assert.ok(!media.includes('id="save-activity"'));
  assert.match(css, /\.form-media-row \{ display: flex; flex-wrap: wrap;/);
  assert.match(css, /#activity-form \.form-actions \{ display: flex; justify-content: flex-end;/);
});
