const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {test} = require('node:test');
const {execFileSync} = require('node:child_process');
const jsQR = require('../static/vendor/jsqr.js');
const source = fs.readFileSync('static/mobile-scan.js', 'utf8');
const origin = 'https://admin.zijing.org.cn';
const path = '/m/' + 'a'.repeat(32);
const target = origin + '/m/' + 'b'.repeat(32) + '?t=' + 'c'.repeat(32) + '&e=4102444800&s=' + 'd'.repeat(64);

function setup(detector, image) {
  let stopped = false, next;
  const visits = [];
  const elements = {};
  function element(id) {
    return elements[id] ??= {hidden: true, lastChild: {}, readyState: 2, play: async () => {},
      videoWidth: 800, videoHeight: 800};
  }
  const track = {stop() { stopped = true; }};
  const camera = {getVideoTracks: () => [track], getTracks: () => [track]};
  const navigator = {mediaDevices: {getUserMedia: async () => camera}};
  vm.runInNewContext(source, {
    window: {isSecureContext: true, BarcodeDetector: detector, jsQR, addEventListener() {}},
    document: {getElementById: element, querySelector: element, addEventListener() {},
      createElement: () => ({getContext: () => ({drawImage() {}, getImageData: () => ({data: image})})})},
    location: {origin, pathname: path, replace: url => visits.push(url)}, navigator, URL,
    setTimeout(fn) { next = fn; }, clearTimeout() {},
  });
  return {visits, navigator, start: element('rescan').onclick, stopped: () => stopped, tick: () => next()};
}

test('local jsQR reads a real upload QR without a photo or network call', async () => {
  const pixels = execFileSync(process.env.PYTHON || 'python3', ['-c', `
import io, sys, segno
from PIL import Image
buf = io.BytesIO()
segno.make(sys.argv[1], error="Q").save(buf, kind="png", scale=6, border=2, dark="#172922", light="#ffffff")
sys.stdout.buffer.write(Image.open(buf).convert("RGBA").resize((640,640), Image.Resampling.NEAREST).tobytes())
`, target], {maxBuffer: 2000000});
  const scan = setup(undefined, new Uint8ClampedArray(pixels));
  await scan.start();
  assert.deepEqual(scan.visits, [target]);
  assert.ok(scan.stopped());
});

test('ignore external and current codes, then navigate automatically', async () => {
  const frames = [target.replace(origin, 'https://example.org'), target.replace('b'.repeat(32), 'a'.repeat(32)), target];
  const scan = setup(class {async detect() { return [{rawValue: frames.shift()}]; }});
  await scan.start();
  await scan.tick();
  assert.deepEqual(scan.visits, []);
  await scan.tick();
  assert.deepEqual(scan.visits, [target]);
  assert.ok(scan.stopped());
});

test('stop releases a camera that arrives after cancellation', async () => {
  const scan = setup();
  const opening = scan.start();
  await scan.start();
  await opening;
  assert.ok(scan.stopped());
  assert.deepEqual(scan.visits, []);
});
