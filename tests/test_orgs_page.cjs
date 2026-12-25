const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const html = fs.readFileSync('static/index.html', 'utf8');
const app = fs.readFileSync('static/app.js', 'utf8');
const orgs = fs.readFileSync('static/orgs.js', 'utf8');
const css = fs.readFileSync('static/style.css', 'utf8');

test('organization management menu, page, and dialogs are wired', () => {
  assert.match(html, /<a id="orgs-link" href="#orgs"/);
  assert.match(html, /<section id="orgs"[^>]*hidden>/);
  assert.match(html, /<script defer src="\/static\/orgs.js"><\/script>/);
  for (const id of ['orgs-switch', 'orgs-members', 'orgs-add-member', 'orgs-create', 'orgs-rename',
                    'orgs-member-dialog', 'orgs-password-dialog', 'orgs-name-dialog']) {
    assert.ok(html.includes(`id="${id}"`), `missing ${id}`);
  }
});

test('router shows the orgs page and highlights its nav', () => {
  assert.match(app, /const isOrgs = destination === "orgs";/);
  assert.match(app, /\$\("orgs"\)\.hidden = !isOrgs;/);
  assert.match(app, /\["orgs-link", isOrgs\]/);
});

test('orgs page calls the management APIs and switches org via session', () => {
  assert.match(orgs, /\/api\/orgs/);
  assert.match(orgs, /\/api\/session\/org/);
  assert.match(orgs, /method: "POST"/);
  assert.match(orgs, /method: "PUT"/);
  assert.match(orgs, /method: "DELETE"/);
  assert.match(orgs, /\/password/);
  // 切换组织后整页刷新以加载该组织数据。
  assert.match(orgs, /location\.reload\(\)/);
});

test('orgs action buttons are visible (actions panel shown)', () => {
  // actions-panel 默认 display:none，组织页必须显式开启，否则添加组织/成员按钮不可见。
  assert.match(css, /#orgs \.dictionary-actions-panel \{ display: flex; \}/);
});
