const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/activities.html', 'utf8');
const js = fs.readFileSync('static/activities.js', 'utf8');
const css = fs.readFileSync('static/activities.css', 'utf8');

test('detail page mirrors edit layout: fields+copy left, poster right, photos|videos below', () => {
  const detail = html.slice(html.indexOf('id="detail-page"'), html.indexOf('id="edit-page"'));
  // 上方左右：左 detail-left（字段 + 文案），右海报。
  assert.ok(detail.indexOf('class="detail-main"') < detail.indexOf('class="detail-left"'));
  const left = detail.slice(detail.indexOf('class="detail-left"'), detail.indexOf('detail-poster-block'));
  assert.ok(left.indexOf('id="detail-meta"') < left.indexOf('id="detail-copy"'));
  assert.ok(detail.indexOf('detail-poster-block') > detail.indexOf('id="detail-copy"'));
  // 6 字段每行 3 个（两行）。
  assert.match(css, /#detail-page \.detail-meta\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/);
  assert.match(css, /\.detail-main\{display:grid;grid-template-columns:minmax\(0,1\.25fr\) minmax\(0,1fr\)/);
  // 下方照片|视频左右。
  const galleries = detail.slice(detail.indexOf('class="detail-galleries"'));
  assert.ok(galleries.indexOf('id="detail-photos"') < galleries.indexOf('id="detail-videos"'));
  // 无海报时隐藏海报区块。
  assert.match(js, /poster\.closest\('section'\)\.hidden = !item\.poster;/);
  // 结束活动（原活动结束）与删除活动同一行（底部 danger zone）。
  const heading = detail.slice(detail.indexOf('class="heading"'), detail.indexOf('class="detail-main"'));
  assert.ok(!heading.includes('id="end-activity"'));
  const danger = detail.slice(detail.indexOf('class="detail-danger-zone"'));
  assert.ok(danger.includes('id="end-activity"'));
  assert.ok(danger.includes('结束活动'));
  assert.ok(danger.indexOf('id="end-activity"') < danger.indexOf('id="delete-activity"'));
});

test('detail poster height matches left column via absolute fill', () => {
  assert.match(css, /#detail-page \.detail-poster-block\{position:relative;/);
  assert.match(css, /#detail-page \.detail-poster-block \.poster\{position:absolute;inset:0;width:100%;height:100%;/);
});
