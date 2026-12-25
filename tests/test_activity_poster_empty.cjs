const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const js = fs.readFileSync('static/activities.js', 'utf8');
const css = fs.readFileSync('static/activities.css', 'utf8');

test('activity list centers the no-poster placeholder', () => {
  assert.match(js, /poster\.className = 'poster-empty'; poster\.append\(element\('span', '—', 'muted'\)\)/);
  assert.match(css, /\.activities-table td\.poster-empty\{text-align:center;vertical-align:middle\}/);
  assert.match(css, /#categories-page \.activities-table td\.poster-empty \{ display: grid; place-items: center; \}/);
});
