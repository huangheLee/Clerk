const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const app = fs.readFileSync('static/app.js', 'utf8');
const helper = app.slice(app.indexOf('window.directMediaUrl ='), app.indexOf('const states ='));

test('preview and download routes use the signed IP while unrelated routes stay local', () => {
  const state = {limits: {direct_origin: 'https://82.157.5.60', direct_read_ticket: 'signed.test'}};
  const context = {window: {}, state, URL};
  vm.runInNewContext(helper, context);
  const id = 'a'.repeat(32);
  for (const path of [
    `/api/jobs/${id}/files/0?preview=1`, `/api/jobs/${id}/files/0`,
    `/api/jobs/${id}/files/0/cover`, `/api/jobs/${id}/outputs/1`,
    `/api/activity-assets/${id}`, `/editor/images/${id}?download=1`,
    `/api/documents/${id}/export/pdf`,
  ]) {
    const direct = new URL(context.window.directMediaUrl(path));
    assert.equal(direct.origin, 'https://82.157.5.60');
    assert.equal(direct.pathname, path.split('?')[0]);
    assert.equal(direct.searchParams.get('ticket'), 'signed.test');
  }
  assert.equal(context.window.directMediaUrl('/api/config'), '/api/config');
  assert.equal(context.window.directMediaUrl('https://example.com/file'), 'https://example.com/file');
});
