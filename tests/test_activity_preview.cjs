const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/activities.html', 'utf8');
const js = fs.readFileSync('static/activities.js', 'utf8');
const css = fs.readFileSync('static/activities.css', 'utf8');

test('activity edit shows asset previews, save on own row, back aligned with poster', () => {
  // 预览显示实际图片/视频。
  assert.match(js, /const media = element\(kind === 'videos' \? 'video' : 'img'\);/);
  assert.match(js, /media\.src = assetReadUrl\(id\);/);
  assert.match(css, /\.asset-thumb img \{/);
  assert.match(css, /\.asset-thumb video \{/);
  // 保存按钮单独成行（在 form-media-row 之外）。
  const form = html.slice(html.indexOf('id="activity-form"'), html.indexOf('</form>', html.indexOf('id="activity-form"')));
  const mediaRow = form.slice(form.indexOf('class="form-media-row"'), form.indexOf('</div>', form.indexOf('id="videos-preview"')));
  assert.ok(!mediaRow.includes('id="save-activity"'));
  assert.ok(form.indexOf('id="save-activity"') > form.indexOf('id="videos-preview"'));
  assert.match(css, /#activity-form \.form-actions \{ display: flex; justify-content: flex-end;/);
  // 返回按钮与海报右对齐（edit-head 与表单同宽）。
  assert.match(css, /\.edit-head \{[^}]*max-width: 1080px;/);
  assert.match(css, /#activity-form \{ display: grid; gap: 24px; max-width: 1080px; \}/);
});
