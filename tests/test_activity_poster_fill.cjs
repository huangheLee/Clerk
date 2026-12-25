const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/activities.html', 'utf8');
const js = fs.readFileSync('static/activities.js', 'utf8');
const css = fs.readFileSync('static/activities.css', 'utf8');

test('poster fills column, single display, no background/border', () => {
  // 预览在拖拽框内，有图时隐藏提示并去边框底色（不重叠显示两个）。
  const poster = html.slice(html.indexOf('class="poster-field"'), html.indexOf('</label>', html.indexOf('class="poster-field"')));
  assert.ok(poster.indexOf('id="poster-drop"') < poster.indexOf('id="poster-preview"'));
  assert.match(js, /drop\.classList\.toggle\('has-poster', !!state\.poster\);/);
  assert.match(js, /drop\.querySelector\('\.asset-drop-hint'\)\.hidden = !!state\.poster;/);
  // 撑满右栏宽度与高度（标题到文案）。
  assert.match(css, /#activity-form \.poster-field \{ align-self: stretch;[^}]*display: flex; flex-direction: column;/);
  assert.match(css, /#activity-form \.poster-field \.asset-drop\.has-poster \{ border: 0; background: none; padding: 0;/);
  assert.match(css, /#activity-form \.poster-field #poster-preview \.asset-thumb img \{ width: 100%; height: 100%; object-fit: contain; background: none; border: 0;/);
});
