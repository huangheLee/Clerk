const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {test} = require('node:test');

const source = fs.readFileSync('static/app.js', 'utf8');
const block = source.slice(source.indexOf('function uploadNext()'), source.indexOf('\nfunction quickLocked('));
const tick = () => new Promise(resolve => setImmediate(resolve));

test('desktop file uploads send up to six chunks concurrently and account progress by confirmed bytes', async () => {
  const active = [];
  const sent = [];
  const item = {name: 'sample.mov', file: {size: 14}};
  const context = vm.createContext({
    QUICK_UPLOAD_CONCURRENCY: 6,
    QUICK_UPLOAD_CHUNK: 2,
    quickBusy: false,
    quickMode: () => 'upload',
    fileModes: ['upload', 'capture', 'record'],
    quickDialog: {open: true},
    quickItems: [item],
    quickDraft: 'draft',
    quickUploadOrigin: 'https://82.157.5.60',
    quickUploadToken: 'ticket',
    quickUploads: new Map(),
    quickUploading: 0,
    quickUploadSlots: 0,
    quickUploadWaiters: [],
    quickAborted: false,
    state: {limits: {upload_chunk: 2}},
    renderQuickList() {}, syncModeLock() {}, message() {},
    uploadPiece: (path, _file, offset, _completed, _total, _status, chunkSize, token) => new Promise(resolve => {
      assert.equal(path, 'https://82.157.5.60/api/jobs/draft/files/0');
      assert.equal(token, 'ticket');
      assert.equal(chunkSize, 2);
      const request = {offset, resolve: () => {active.splice(active.indexOf(request), 1); resolve({offset: offset + 2});}};
      active.push(request);
      sent.push(offset);
    }),
  });
  vm.runInContext(block, context);
  const upload = context.uploadFile(0);
  await tick();
  assert.equal(active.length, 6);
  assert.deepEqual([...sent].sort((a, b) => a - b), [0, 2, 4, 6, 8, 10]);
  active[0].resolve();
  await tick();
  assert.equal(active.length, 6);
  assert.ok(sent.includes(12));
  for (const request of [...active]) request.resolve();
  await upload;
  assert.equal(context.quickUploads.get(0).status, 'done');
  assert.equal(context.quickUploads.get(0).uploaded, 14);
});
