const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {test} = require('node:test');

const source = fs.readFileSync('static/app.js', 'utf8');
const block = source.slice(source.indexOf('function uploadNext()'), source.indexOf('\nfunction quickLocked('));
const tick = () => new Promise(resolve => setImmediate(resolve));

test('desktop file uploads send up to four chunks concurrently and account progress by confirmed bytes', async () => {
  const active = [];
  const sent = [];
  const item = {name: 'sample.mov', file: {size: 10}};
  const context = vm.createContext({
    QUICK_UPLOAD_CONCURRENCY: 4,
    quickBusy: false,
    quickMode: () => 'upload',
    quickDialog: {open: true},
    quickItems: [item],
    quickDraft: 'draft',
    quickUploads: new Map(),
    quickUploading: 0,
    quickUploadSlots: 0,
    quickUploadWaiters: [],
    quickAborted: false,
    state: {limits: {upload_chunk: 2}},
    renderQuickList() {}, syncModeLock() {}, message() {},
    uploadPiece: (_path, _file, offset) => new Promise(resolve => {
      const request = {offset, resolve: () => {active.splice(active.indexOf(request), 1); resolve({offset: offset + 2});}};
      active.push(request);
      sent.push(offset);
    }),
  });
  vm.runInContext(block, context);
  const upload = context.uploadFile(0);
  await tick();
  assert.equal(active.length, 4);
  assert.deepEqual([...sent].sort((a, b) => a - b), [0, 2, 4, 6]);
  active[0].resolve();
  await tick();
  assert.equal(active.length, 4);
  assert.ok(sent.includes(8));
  for (const request of [...active]) request.resolve();
  await upload;
  assert.equal(context.quickUploads.get(0).status, 'done');
  assert.equal(context.quickUploads.get(0).uploaded, 10);
});
