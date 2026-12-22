const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {test} = require('node:test');
const source = fs.readFileSync('static/mobile-upload.js', 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const slot = 256 * 1024;

async function setup(size) {
  const sent = [];
  let poll, status = {items: []}, finished = false;
  const element = () => ({
    classList: {toggle() {}}, childNodes: [], append() {}, replaceChildren() {},
    showModal() { finished = true; },
  });
  const context = vm.createContext({
    performance, setTimeout, clearTimeout, AbortController, URLSearchParams,
    location: {pathname: '/m/test'}, navigator: {userAgent: 'test'},
    window: {addEventListener() {}},
    document: {getElementById: element, querySelector: element, createElement: element},
    setInterval(fn) { poll = fn; }, clearInterval() {},
    fetch(url, opts) {
      const response = data => ({ok: true, headers: new Map(), json: async () => data});
      if (url.endsWith('/status')) return Promise.resolve(response(status));
      if (url.endsWith('/items')) return Promise.resolve(response({index: 2}));
      return new Promise(resolve => {
        const {start, end} = opts.body;
        sent.push({start, signal: opts.signal, complete: received => resolve(response({offset: end, received}))});
      });
    },
    file: {size, type: 'audio/wav', name: 'test.wav', slice: (start, end) => ({start, end})},
  });
  vm.runInContext(source, context);
  await tick();
  vm.runInContext('picker.onchange({target: {files: [file]}})', context);
  await tick();
  return {sent, context, finished: () => finished, async report(received, ranges) {
    status = {items: [{index: 0, size, received: size, ranges: [[0, size]]},
                      {index: 2, size, received, ranges}]};
    await poll();
    await tick();
  }};
}

test('polling unblocks all three missing PUT responses and validates partial and final ranges', async () => {
  const size = 6 * slot + 13;
  const {sent, report, finished} = await setup(size);
  assert.equal(sent.length, 3);
  await report(3 * slot, [[0, 3 * slot]]);
  assert.equal(sent.length, 6);
  assert.ok(sent.slice(0, 3).every(x => x.signal.aborted));
  await report(4 * slot, [[0, 3.5 * slot], [4.5 * slot, 5 * slot]]);
  assert.equal(sent.length, 6);
  await report(4 * slot, [[0, 3 * slot], [5 * slot, 6 * slot]]);
  assert.equal(sent.length, 7);
  assert.equal(sent[6].start, 6 * slot);
  assert.equal(finished(), false);
  await report(size, [[0, size]]);
  assert.equal(finished(), true);
  assert.equal(sent.length, 7);
});

test('each PUT frees a slot immediately and halt prevents further sends', async () => {
  const {sent, context} = await setup(5 * slot);
  sent[1].complete(slot);
  await tick();
  assert.equal(sent.length, 4);
  assert.equal(sent[3].start, 3 * slot);
  vm.runInContext('halt("stop")', context);
  for (const request of sent) request.complete(4 * slot);
  await tick();
  assert.equal(sent.length, 4);
});
