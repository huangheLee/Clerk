const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {test} = require('node:test');
const source = fs.readFileSync('static/mobile-upload.js', 'utf8');

test('each acknowledged chunk immediately frees a slot; stopped uploads do not restart', async () => {
  const sent = [];
  class XHR {
    upload = {};
    addEventListener() {}
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return 'read;dur=10'; }
    send(body) { this.body = body; sent.push(this); }
    complete(received) {
      this.upload.onload();
      this.status = 200;
      this.responseText = JSON.stringify({received});
      this.onload();
    }
  }
  const context = vm.createContext({XMLHttpRequest: XHR, performance, setTimeout, console});
  vm.runInContext(`
    const SLOT = 256 * 1024, CONC = 3, SLOT_RETRIES = 4;
    const token = 'test', linkHeaders = {}, activeXhrs = new Set();
    let halted = false;
    function log() {}
    function paint() {}
    const entry = {index: 0, size: SLOT * 5, received: 0, xhrs: new Set(),
      slots: new Map(Array.from({length: 5}, (_, i) => [i, {acked: false}])),
      file: {slice: (start, end) => ({start, end})}};
    ${source.slice(source.indexOf('function sendSlot('), source.indexOf('function halt('))}
    for (let slot = 0; slot < 5; slot++) queue.push({run: () => runSlot(entry, slot)});
    pump();
  `, context);
  assert.equal(sent.length, 3);
  sent[1].complete(256 * 1024);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 4, 'must not wait for other chunks in the first batch');
  assert.equal(sent[3].body.start, 3 * 256 * 1024);
  vm.runInContext('halted = true;', context);
  sent[0].complete(512 * 1024);
  sent[2].complete(768 * 1024);
  sent[3].complete(1024 * 1024);
  await new Promise(resolve => setImmediate(resolve));
  await vm.runInContext('runSlot(entry, 4)', context);
  assert.equal(sent.length, 4, 'halt must prevent queued chunks and retries from restarting');
});
