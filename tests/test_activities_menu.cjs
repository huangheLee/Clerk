const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const js = fs.readFileSync('static/workflow.js', 'utf8');

test('clicking the activities menu returns the iframe from detail to the list', () => {
  assert.match(js, /\$\("activities-link"\)\?\.addEventListener\("click"/);
  // 详情/编辑/新建（非 category=）时重置 iframe hash 回列表。
  assert.match(js, /if \(hash && !hash\.startsWith\("category="\)\) win\.location\.hash = "";/);
});
