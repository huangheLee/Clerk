const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('static/workflow.js', 'utf8');
const block = source.slice(source.indexOf('  // 文件中心：'), source.indexOf('  function workflowRoute()'));
const groups = [{id: 'a', name: '课程'}, {id: 'b', name: '活动'}];
const deferred = () => {let resolve; const promise = new Promise(r => {resolve = r;}); return {promise, resolve};};
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup(api) {
  const elements = new Map();
  function make(id) {
    return {id, dataset: {}, style: {}, children: [], scrollLeft: 0, hidden: false, attrs: {},
      setAttribute(key, value) {this.attrs[key] = value;},
      append(...items) {this.children.push(...items);},
      prepend(...items) {this.children.unshift(...items);},
      insertBefore(item, before) {this.children.splice(this.children.indexOf(before), 0, item);},
      get firstElementChild() {return this.children[0];},
      replaceChildren(...items) {this.children = items;},
      querySelectorAll() {return this.filters || [];}};
  }
  const $ = id => {if (!elements.has(id)) elements.set(id, make(id)); return elements.get(id);};
  const filters = ['image', 'audio', 'video', 'text', 'document', 'all'].map(filter => {
    const button = make('filter-' + filter);
    button.dataset.filter = filter;
    return button;
  });
  $('file-center-filters').filters = filters;
  const messages = [];
  const context = vm.createContext({
    $, node: (tag, className, text) => {const el = make(tag); el.className = className; el.textContent = text || ''; return el;},
    shared: 'a',
    window: {getSharedGroupId: () => context.shared, setSharedGroupId: id => {context.shared = id;}, directMediaUrl: url => url,
      openImagePreview: (...args) => {context.imagePreview = args;}},
    api: async (url, options) => {
      if (url === '/api/task-groups') return {task_groups: groups};
      return api(url, options);
    },
    ensureTaskGroups: async () => {},
    message: (...args) => messages.push(args),
    libraryItem: doc => {const item = make('li'); item.doc = doc; item.append(make('a')); return item;},
    document: {createElementNS(namespaceURI, tag) {
      const element = make(tag);
      element.namespaceURI = namespaceURI;
      element.classList = {add: name => {element.className = name;}};
      return element;
    }},
    editTime: {format: () => '2026年12月23日 10:00'},
    displaySize: size => size + ' B',
    location: {},
    pendingGroupCreate: false,
  });
  vm.runInContext(block, context);
  return {context, $, filters, messages, read: expr => vm.runInContext(expr, context)};
}

const files = [
  {id: 'd1', name: '讲稿', type: 'document', kind: '文档', updated: 3, url: '#doc=d1'},
  {id: 'j-0', name: '录音.mp3', type: 'audio', size: 2048, updated: 2, url: '/api/jobs/j/files/0'},
  {id: 'j-output-0', name: '录音.txt', type: 'text', size: 100, updated: 1, url: '/api/jobs/j/outputs/0'},
];

test('type filters narrow the file list and mark the active button', async () => {
  const {$, filters, messages, read} = setup(async () => ({files, group_id: 'a'}));
  await read('loadFileCenter()');
  assert.equal($('library-list').children.length, 3);
  const audio = filters.find(button => button.dataset.filter === 'audio');
  audio.onclick();
  assert.equal(read('fileCenterFilter'), 'audio');
  assert.equal($('library-list').children.length, 1);
  assert.equal(audio.attrs['aria-pressed'], 'true');
  assert.equal(filters.find(button => button.dataset.filter === 'all').attrs['aria-pressed'], 'false');
  filters.find(button => button.dataset.filter === 'video').onclick();
  assert.equal($('library-list').children.length, 0);
  assert.deepEqual(messages.at(-1), ['library-message', '没有该类型的文件。']);
});

test('file rows preview by clicking the row itself, keep a horizontal download link, and documents open in the editor', async () => {
  const {context, $, read, filters} = setup(async () => ({files: [
    ...files, {id: 'img', name: '图片 aaaaaaaa.png', type: 'image', size: 8, updated: 4, url: '/editor/images/img'},
  ], group_id: 'a'}));
  await read('loadFileCenter()');
  const rows = $('library-list').children;
  for (const filter of filters) {
    assert.equal(filter.children[0].namespaceURI, 'http://www.w3.org/2000/svg');
    assert.equal(filter.children[0].attrs['data-type'], filter.dataset.filter);
  }
  const audio = rows.find(row => row.children?.[0]?.href === '/api/jobs/j/files/0?preview=1');
  assert.equal(audio.children[0].target, undefined);
  // 行内只有标题，无单独预览按钮；下载是行的兄弟节点。
  assert.equal(audio.children[0].children.length, 2);
  assert.equal(audio.children[0].children[0].attrs['data-type'], 'audio');
  assert.equal(audio.children[1].href, '/api/jobs/j/files/0');
  assert.equal(audio.children[1].download, '录音.mp3');
  assert.equal(audio.children[1].textContent, '下载');
  // 音视频/文本行附带重命名按钮。
  assert.equal(audio.children[2].textContent, '重命名');
  const text = rows.find(row => row.children?.[0]?.href === '/api/jobs/j/outputs/0?preview=1');
  assert.equal(text.children[0].children[0].attrs['data-type'], 'text');
  assert.equal(text.children[2].textContent, '重命名');
  const image = rows.find(row => row.children?.[0]?.href === '/editor/images/img');
  assert.equal(image.children[0].children.length, 2);
  assert.equal(image.children[0].children[0].attrs['data-type'], 'image');
  // 图片改为弹窗内预览：不再新开页面，点击调用 openImagePreview。
  assert.equal(image.children[0].target, undefined);
  let prevented = false;
  image.children[0].onclick({preventDefault() {prevented = true;}});
  assert.ok(prevented);
  assert.deepEqual(context.imagePreview, ['/editor/images/img', '图片 aaaaaaaa.png']);
  assert.equal(image.children[1].download, '图片 aaaaaaaa.png');
  const doc = rows.find(row => row.doc);
  assert.equal(doc.doc.title, '讲稿');
  assert.equal(doc.doc.kind, '文档');
  assert.equal(doc.firstElementChild.children[0].attrs['data-type'], 'document');
  const css = fs.readFileSync('static/style.css', 'utf8');
  assert.match(css, /\.file-center-download, \.file-center-rename \{ flex: 0 0 auto; white-space: nowrap; \}/);
});

test('MOV click opens the media preview player instead of navigating to the download URL', async () => {
  const {context, $, read} = setup(async () => ({files: [
    {id: 'job-0', job_id: 'job', name: 'IMG_6251.MOV', type: 'video', size: 4096, updated: 2,
      url: '/api/jobs/job/files/0'},
  ], group_id: 'a'}));
  let preview;
  context.window.openMediaPreview = (...args) => {preview = args;};
  await read('loadFileCenter()');
  const [row] = $('library-list').children;
  const [link, download] = row.children;
  let prevented = false;
  link.onclick({preventDefault() {prevented = true;}});
  assert.equal(link.children[0].attrs['data-type'], 'video');
  assert.equal(prevented, true);
  assert.equal(preview[0].id, 'job');
  assert.equal(preview[1], 0);
  assert.equal(preview[2], 'IMG_6251.MOV');
  assert.equal(link.target, undefined);
  assert.equal(download.href, '/api/jobs/job/files/0');
  assert.equal(download.download, 'IMG_6251.MOV');
});

test('late file response cannot overwrite a newer group selection', async () => {
  const a = deferred(), b = deferred();
  const {context, $, read} = setup(url => url.endsWith('group=a') ? a.promise : b.promise);
  const first = read('loadFileCenter()');
  await tick();
  context.shared = 'b';
  const second = read('loadFileCenter()');
  await tick();
  b.resolve({files: [{id: 'b-file', name: '乙', type: 'text', updated: 1}], group_id: 'b'});
  await second;
  a.resolve({files: [{id: 'a-file', name: '甲', type: 'text', updated: 1}], group_id: 'a'});
  await first;
  assert.equal(read('fileCenterGroupId'), 'b');
  assert.equal(read('fileCenterFiles')[0].id, 'b-file');
  assert.equal($('file-center-group-tabs').children.length, 2);
  assert.equal($('file-center-group-tabs').children[1].attrs['aria-selected'], 'true');
});
