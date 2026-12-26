const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('static/app.js', 'utf8');
const src = app.slice(app.indexOf('function createAudioPlayer('), app.indexOf('async function openMediaPreview('));

function fakeAudio() {
  const listeners = {};
  return {
    tag: 'audio',
    preload: '', src: '', currentTime: 0, duration: Infinity, paused: true,
    addEventListener(name, fn) { (listeners[name] ||= []).push(fn); },
    fire(name) { (listeners[name] || []).forEach(fn => fn()); },
    play() { this.paused = false; this.fire('play'); return Promise.resolve(); },
    pause() { this.paused = true; this.fire('pause'); },
  };
}

function setup(knownDuration) {
  const audio = fakeAudio();
  const ctx = vm.createContext({
    node(tag, className, text) {
      const listeners = {};
      return {
        tag, className: className || '', children: [], textContent: text ?? '',
        append(...n) { this.children.push(...n); },
        setAttribute(k, v) { this[k] = v; },
        addEventListener(name, fn) { (listeners[name] ||= []).push(fn); },
        fire(name) { (listeners[name] || []).forEach(fn => fn()); },
      };
    },
    formatDuration(seconds) {
      const total = Math.max(0, Math.round(seconds));
      const m = Math.floor(total / 60), s = String(total % 60).padStart(2, '0');
      return `${m}:${s}`;
    },
    document: {createElement: () => audio},
    isFinite,
  });
  vm.runInContext(src, ctx);
  const wrap = ctx.createAudioPlayer('blob:x', knownDuration);
  return {ctx, audio, wrap};
}

test('uses the probed duration for total time and seek range', () => {
  const {wrap} = setup(65);
  const [audio, play, current, seek, total] = wrap.children;
  assert.equal(audio.tag, 'audio');
  assert.equal(total.textContent, '1:05');
  assert.equal(seek.max, '65');
  assert.equal(current.textContent, '0:00');
});

test('keeps probed duration when the container reports Infinity (WebM)', () => {
  const {audio, wrap} = setup(65);
  const seek = wrap.children[3], total = wrap.children[4];
  audio.duration = Infinity;
  audio.fire('loadedmetadata');
  audio.fire('durationchange');
  assert.equal(total.textContent, '1:05');
  assert.equal(seek.max, '65');
});

test('timeupdate advances current time and progress', () => {
  const {audio, wrap} = setup(65);
  const current = wrap.children[2], seek = wrap.children[3];
  audio.currentTime = 30;
  audio.fire('timeupdate');
  assert.equal(current.textContent, '0:30');
  assert.equal(seek.value, '30');
});

test('play button toggles playback and icon label', () => {
  const {audio, wrap} = setup(65);
  const play = wrap.children[1];
  play.onclick();
  assert.equal(audio.paused, false);
  assert.equal(play['aria-label'], '暂停');
  play.onclick();
  assert.equal(audio.paused, true);
  assert.equal(play['aria-label'], '播放');
});

test('seeking updates currentTime on change', () => {
  const {audio, wrap} = setup(65);
  const current = wrap.children[2], seek = wrap.children[3];
  seek.value = '40';
  seek.fire('input');
  assert.equal(current.textContent, '0:40');
  seek.fire('change');
  assert.equal(audio.currentTime, 40);
});
