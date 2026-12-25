const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const css = fs.readFileSync('static/style.css', 'utf8');

test('workbench draggable canvas spans full page width without a cap', () => {
  assert.match(css, /#library \{ position: relative; width: 100%; padding: clamp\(20px, 3vw, 36px\) 0 48px; \}/);
  assert.match(css, /\.workbench-toolbar \{ padding-inline: clamp\(16px, 3vw, 40px\); \}/);
  assert.ok(!/#library \{[^}]*80rem/.test(css));
});
