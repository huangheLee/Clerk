"use strict";
if (new URLSearchParams(location.search).has('embed')) {
  document.body.classList.add('embedded');
  // 分组栏与外层菜单页对齐：iframe 内的 vw 是 iframe 宽度，clamp 留白须按外层视口计算。
  const syncLayout = () => {
    let vw = innerWidth;
    try { vw = window.parent.innerWidth || vw; } catch { /* 跨域时退回本頁视口 */ }
    // 移动端与外层菜单页留白一致（16px 14px / 窄屏 10px），切换菜单时分组与加号位置对齐。
    let block, inline;
    if (vw <= 480) { block = 16; inline = 10; }
    else if (vw <= 780) { block = 16; inline = 14; }
    else {
      block = Math.min(36, Math.max(20, vw * 0.03));
      inline = Math.min(40, Math.max(16, vw * 0.03));
    }
    document.querySelector('main').style.padding = `${block}px ${inline}px 48px`;
  };
  // 外层页面已预留滚动条槽位，iframe 内不再重复预留，否则内容比外层菜单页窄一条滚动条。
  syncLayout();
  try { window.parent.addEventListener('resize', syncLayout); } catch { /* 忽略跨域 */ }
}
const $ = id => document.getElementById(id);
const state = {categories: [], category: null, activity: null, editing: null, poster: null, photos: [], videos: []};
const assetUrl = id => `/api/activity-assets/${id}`;
let directConfig = {};
const assetReadUrl = id => {
  if (!directConfig.direct_origin || !directConfig.direct_read_ticket) return assetUrl(id);
  const url = new URL(assetUrl(id), directConfig.direct_origin);
  url.searchParams.set('ticket', directConfig.direct_read_ticket);
  return url.href;
};
function element(tag, text, className) { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (className) node.className = className; return node; }
function notice(text = '') { $('notice').textContent = text; $('notice').hidden = !text; }
async function api(path, options = {}) {
  const response = await fetch(path, {...options, headers: {'X-ASR-Request': '1', ...options.headers}});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}
function json(method, data) { return {method, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data)}; }
async function loadCategories() { state.categories = (await api('/api/activity-categories')).items; }
function show(section) { for (const id of ['categories-page','detail-page','edit-page']) $(id).hidden = id !== section; notice(); }
let routeVersion = 0;
async function route() {
  const version = ++routeVersion;
  const hash = location.hash.slice(1);
  try {
    await loadCategories();
    if (version !== routeVersion) return;
    if (!hash || hash.startsWith('category=')) {
      // 默认沿用其他菜单页选中的分组（若本页存在），否则回退第一个。
      const shared = window.parent !== window ? window.parent.getSharedGroupId?.() : null;
      const fallback = state.categories.find(item => item.id === shared)?.id || state.categories[0]?.id;
      const selected = hash ? hash.slice(9) : fallback;
      state.category = state.categories.find(item => item.id === selected) || null;
      if (hash && !state.category) throw new Error('分组不存在。');
      show('categories-page');
      renderCategories();
      $('new-activity').disabled = !state.category;
      const items = state.category
        ? (await api(`/api/activity-categories/${state.category.id}/activities`)).items : [];
      if (version !== routeVersion) return;
      renderActivities(items); return;
    }
    if (hash.startsWith('activity=')) {
      state.activity = await api(`/api/activities/${hash.slice(9)}`);
      show('detail-page'); renderDetail(state.activity); return;
    }
    if (hash === 'new' || hash.startsWith('edit=')) {
      state.editing = hash === 'new' ? null : await api(`/api/activities/${hash.slice(5)}`);
      if (state.editing?.ended_at) {
        location.hash = `activity=${state.editing.id}`;
        notice('活动已结束，活动信息不可编辑。');
        return;
      }
      show('edit-page'); renderForm(); return;
    }
    location.hash = '';
  } catch (error) { notice(error.message); }
}
function renderCategories() {
  // 与「音频转录」页分组栏同款：下划线选中态按钮，无计数徽标。
  // 只显示开启「线下活动」菜单的分组，向左递补不留空缺。
  const tabs = state.categories.map(category => {
    const button = element('button', category.name, 'dictionary-group-tab');
    button.type = 'button';
    button.title = category.name;
    button.setAttribute('aria-pressed', String(category.id === state.category?.id));
    button.onclick = () => {
      if (window.parent !== window) window.parent.setSharedGroupId?.(category.id);
      location.hash = `category=${category.id}`;
    };
    return button;
  });
  $('categories').replaceChildren(...tabs);
}
function renderActivities(items) {
  const rows = items.map(item => {
    const row = element('tr');
    // 整行可点进详情；标题链接自带跳转、图片单元格放大海报，均不经过行点击。
    row.onclick = event => {
      if (event.target.closest('a, .poster-cell')) return;
      location.hash = `activity=${item.id}`;
    };
    const name = element('td');
    const a = element('a', undefined, 'activity-link'); a.href = `#activity=${item.id}`;
    a.append(element('strong', item.title)); name.append(a);
    const poster = element('td');
    if (item.poster) {
      poster.className = 'poster-cell';
      const zoom = element('button', undefined, 'poster-zoom');
      zoom.type = 'button';
      zoom.title = '点击放大查看';
      const img = element('img', undefined, 'list-poster'); img.src = assetReadUrl(item.poster); img.alt = ''; img.loading = 'lazy';
      zoom.append(img);
      // 整个单元格（含图片周围留白）点击都放大；键盘回车经按钮冒泡到这里。
      poster.onclick = event => { event.stopPropagation(); openPoster(item.poster); };
      poster.append(zoom);
    }
    else { poster.className = 'poster-empty'; poster.append(element('span', '—', 'muted')); }
    const date = element('td', formatDate(item.date));
    const clock = element('td', item.time || '—');
    const venue = element('td', item.venue || '—');
    const count = element('td', String(item.attendee_count ?? 0));
    row.append(name, poster, date, clock, venue, count); return row;
  });
  $('activities').replaceChildren(...rows);
  $('activities-empty').hidden = items.length > 0;
  $('activities-empty').textContent = state.category
    ? '这个分组还没有活动，点击“＋”新增活动。' : '还没有可用的活动分组。';
}
function openPoster(id) {
  $('poster-viewer-img').src = assetReadUrl(id);
  $('poster-viewer').showModal();
}
$('poster-viewer').onclick = () => $('poster-viewer').close();
function formatDate(value) {
  if (!value) return '—';
  const day = new Date(`${value}T00:00:00`);
  if (Number.isNaN(day.getTime())) return value;
  return `${value}（${['周日', '周一', '周二', '周三', '周四', '周五', '周六'][day.getDay()]}）`;
}
function formatPrice(value) {
  if (value === null || value === undefined || value === '') return '—';
  return '¥' + (Number.isInteger(value) ? value : Number(value).toFixed(2));
}
function renderDetail(item) {
  $('detail-title').textContent = item.title;
  $('detail-meta').replaceChildren(...[
    ['活动日期', formatDate(item.date)],
    ['活动时间', item.time || '—'],
    ['活动场地', item.venue || '—'],
    ['报名人数', `${item.attendees.length} 人`],
    ['报名费', formatPrice(item.price)],
    ['收款人', item.payee || '—'],
  ].map(([label, value]) => {
    const group = element('div');
    const dd = element('dd', value);
    // 报名人数可点击：以只读方式查看报名清单。
    if (label === '报名人数') {
      dd.className = 'meta-count-link';
      dd.title = '点击查看报名清单';
      dd.setAttribute('role', 'button');
      dd.tabIndex = 0;
      const openRoster = () => { attendeesReadOnly = true; attendeesView = 'roster'; renderAttendees(); $('attendees-dialog').showModal(); };
      dd.onclick = openRoster;
      dd.onkeydown = event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openRoster(); } };
    }
    group.append(element('dt', label), dd);
    return group;
  }));
  const ended = item.ended_at != null;
  $('end-activity').hidden = ended;
  $('edit-activity').hidden = ended;
  $('ended-badge').hidden = !ended;
  if (ended) $('ended-badge').textContent = `已结束 · ${new Date(item.ended_at * 1000).toLocaleDateString('zh-CN')}`;
  $('detail-copy').textContent = item.copy || '暂无招募文案';
  const poster = $('detail-poster'); poster.hidden = !item.poster;
  poster.closest('section').hidden = !item.poster;
  if (item.poster) { poster.src = assetReadUrl(item.poster); poster.title = '点击放大查看'; poster.onclick = () => openPoster(item.poster); }
  else poster.onclick = null;
  $('detail-photos').replaceChildren(...item.photos.map(id => { const img = element('img'); img.src = assetReadUrl(id); img.alt = '现场照片'; img.loading = 'lazy'; return img; }));
  $('detail-videos').replaceChildren(...item.videos.map(id => { const video = element('video'); video.src = assetReadUrl(id); video.controls = true; video.preload = 'metadata'; return video; }));
  // 空相册整块隐藏，页面更干净。
  $('detail-photos').closest('section').hidden = !item.photos.length;
  $('detail-videos').closest('section').hidden = !item.videos.length;
  document.querySelector('.detail-galleries').hidden = !item.photos.length && !item.videos.length;
  renderAttendees();
}
// 报名清单双视图：报名表总览全部信息；签到表只留名字与签到勾选。
let attendeesView = 'roster';
let attendeesReadOnly = false;
function attendeeFlagCell(person, index, key, label) {
  const cell = element('td');
  const input = element('input'); input.type = 'checkbox'; input.checked = Boolean(person[key]);
  input.setAttribute('aria-label', `${person.name}${label}`);
  input.onchange = async () => {
    const previous = state.activity.attendees[index][key];
    state.activity.attendees[index][key] = input.checked;
    input.disabled = true;
    try {
      state.activity = await api(`/api/activities/${state.activity.id}`, json('PUT', state.activity));
    } catch (error) { input.checked = previous; state.activity.attendees[index][key] = previous; notice(error.message); }
    finally { input.disabled = false; }
  };
  cell.append(input);
  return cell;
}
function attendeeActionsCell(person, index) {
  const actions = element('td', undefined, 'attendee-row-actions');
  const edit = element('button', '编辑'); edit.type = 'button';
  edit.onclick = () => openAttendeeEditor(index);
  const remove = element('button', '删除'); remove.type = 'button'; remove.className = 'danger';
  remove.onclick = async () => {
    if (!confirm(`删除报名人“${person.name}”？`)) return;
    const next = state.activity.attendees.filter((_, position) => position !== index);
    try { state.activity = await saveAttendees(next); renderDetail(state.activity); }
    catch (error) { notice(error.message); }
  };
  actions.append(edit, remove);
  return actions;
}
function renderAttendees() {
  const item = state.activity;
  if (!item) return;
  const checkin = attendeesView === 'checkin';
  const ro = attendeesReadOnly;
  $('attendees-title').textContent = checkin ? '签到表' : '报名清单';
  $('toggle-checkin-view').textContent = checkin ? '报名表' : '签到表';
  // 只读模式隐藏切换视图与添加报名人。
  $('toggle-checkin-view').hidden = ro;
  $('add-attendee-detail').closest('.attendees-actions').hidden = ro;
  document.querySelector('.attendees-table').classList.toggle('checkin', checkin);
  const heads = (checkin ? ['序号', '名字', '签到'] : ['序号', '名字', '职业', '已确认', '已缴费', '已签到', '备注'])
    .map(label => element('th', label, label === '序号' ? 'row-number' : undefined));
  if (!ro) heads.push(element('th', '操作', 'attendee-action-col'));
  $('attendees-head').replaceChildren(...heads);
  const flag = (person, key) => element('td', person[key] ? '✓' : '—');
  $('detail-attendees').replaceChildren(...item.attendees.map((person, index) => {
    const row = element('tr');
    row.append(element('td', String(index + 1), 'row-number'), element('td', person.name));
    if (checkin) {
      // 签到列留白：打印后现场手写签到。
      row.append(element('td', undefined, 'checkin-blank'));
    } else if (ro) {
      row.append(element('td', person.career), flag(person, 'confirmed'), flag(person, 'paid'),
        flag(person, 'checked_in'), element('td', person.note));
    } else {
      row.append(element('td', person.career),
        attendeeFlagCell(person, index, 'confirmed', '已确认'), attendeeFlagCell(person, index, 'paid', '已缴费'),
        attendeeFlagCell(person, index, 'checked_in', '已签到'), element('td', person.note));
    }
    if (!ro) row.append(attendeeActionsCell(person, index));
    return row;
  }));
}
async function saveAttendees(attendees) {
  return api(`/api/activities/${state.activity.id}`, json('PUT', {...state.activity, attendees}));
}
let editingAttendee = null;
function openAttendeeEditor(index = null) {
  editingAttendee = index;
  const person = index === null ? {} : state.activity.attendees[index];
  $('attendee-editor-title').textContent = index === null ? '添加报名人' : '编辑报名人';
  $('attendee-name').value = person.name || '';
  $('attendee-career').value = person.career || '';
  $('attendee-note').value = person.note || '';
  $('attendee-editor-dialog').showModal();
}
function renderAssets(kind) {
  const ids = kind === 'poster' ? state.poster ? [state.poster] : [] : state[kind];
  const parent = $(`${kind}-preview`);
  parent.replaceChildren(...ids.map(id => {
    const thumb = element('div', undefined, 'asset-thumb');
    // 显示实际图片/视频预览，而非仅链接。
    const media = element(kind === 'videos' ? 'video' : 'img');
    media.src = assetReadUrl(id);
    if (kind === 'videos') { media.controls = true; media.preload = 'metadata'; }
    else { media.alt = ''; media.loading = 'lazy'; }
    const remove = element('button', '移除'); remove.type = 'button';
    remove.onclick = event => { event.stopPropagation(); if (kind === 'poster') state.poster = null; else state[kind] = state[kind].filter(value => value !== id); renderAssets(kind); };
    thumb.append(media, remove); return thumb;
  }));
  // 海报：有图时只显示图片（隐藏拖拽提示、去掉拖拽框底色/边框），避免与拖拽区重叠。
  if (kind === 'poster') {
    const drop = $('poster-drop');
    drop.classList.toggle('has-poster', !!state.poster);
    drop.querySelector('.asset-drop-hint').hidden = !!state.poster;
  }
}
function renderForm() {
  const item = state.editing;
  $('edit-title').textContent = item ? '编辑活动' : '新建活动';
  $('edit-back').href = item ? `#activity=${item.id}` : `#category=${state.category?.id || state.categories[0]?.id || ''}`;
  // 类别字段移除：标题行居中显示当前分组名；保存时沿用当前分组（编辑时沿用活动原分组）。
  const categoryId = item?.category_id || state.category?.id || state.categories[0]?.id || '';
  $('edit-category-name').textContent = state.categories.find(category => category.id === categoryId)?.name || '';
  $('edit-name').value = item?.title || '';
  $('edit-venue').value = item?.venue || '';
  $('edit-date').value = item?.date || '';
  // 新建活动默认时间 14:00-18:00；编辑时沿用活动时间。
  const [timeStart = '', timeEnd = ''] = (item?.time || (item ? '' : '14:00-18:00')).split('-');
  $('edit-time-start').value = timeStart;
  $('edit-time-end').value = timeEnd;
  $('edit-price').value = item?.price ?? '';
  $('edit-payee').value = item?.payee || '';
  $('edit-copy').value = item?.copy || '';
  state.poster = item?.poster || null; state.photos = [...(item?.photos || [])]; state.videos = [...(item?.videos || [])];
  for (const kind of ['poster','photos','videos']) renderAssets(kind);
}
async function uploadFile(file, kind, onProgress) {
  const record = await api('/api/activity-assets', json('POST', {name: file.name, size: file.size, kind}));
  let offset = record.offset;
  while (offset < file.size) {
    const end = Math.min(offset + 16 * 1024 * 1024, file.size);
    const response = await api(assetUrl(record.id), {method: 'PUT', headers: {'Upload-Offset': String(offset)}, body: file.slice(offset, end)});
    if (response.offset !== end) throw new Error('附件上传进度异常。');
    offset = end; onProgress(offset, file.size);
  }
  return record.id;
}
async function handleFiles(kind, fileList) {
  const accept = kind === 'videos' ? 'video' : 'image';
  let files = Array.from(fileList).filter(file => file.type.startsWith(accept + '/'));
  if (kind === 'poster') files = files.slice(0, 1);
  if (!files.length) { notice('文件类型不符。'); return; }
  const drop = $(`${kind}-drop`);
  drop.classList.add('uploading');
  try {
    for (const file of files) {
      notice(`正在上传 ${file.name}`);
      const id = await uploadFile(file, accept, (done, total) => notice(`正在上传 ${file.name} ${Math.floor(done / total * 100)}%`));
      if (kind === 'poster') state.poster = id; else state[kind].push(id);
      renderAssets(kind);
    }
    notice('附件上传完成，请保存活动。');
  } catch (error) { notice(error.message); }
  finally { drop.classList.remove('uploading'); }
}
// 拖拽上传组件：拖入文件或点击选择。
for (const kind of ['poster', 'photos', 'videos']) {
  const drop = $(`${kind}-drop`), input = $(`${kind}-file`);
  input.onclick = event => event.stopPropagation();
  drop.onclick = () => input.click();
  input.onchange = () => { handleFiles(kind, input.files); input.value = ''; };
  drop.ondragover = event => { event.preventDefault(); drop.classList.add('dragover'); };
  drop.ondragleave = () => drop.classList.remove('dragover');
  drop.ondrop = event => { event.preventDefault(); drop.classList.remove('dragover'); handleFiles(kind, event.dataTransfer.files); };
}
// 日期年份限 4 位：截断超长年份输入（避免 6 位年份）。
$('edit-date').addEventListener('input', () => {
  const match = $('edit-date').value.match(/^(\d+)-(\d{2})-(\d{2})$/);
  if (match && match[1].length > 4) $('edit-date').value = `${match[1].slice(0, 4)}-${match[2]}-${match[3]}`;
});
// 「下一个周六/周日」：以当前日期（空则今天）为基准取下一个目标星期几，重复点击每次向后推移一周。
const jumpToWeekday = targetDay => {
  const parse = value => { const [y, m, d] = value.split('-').map(Number); return new Date(y, m - 1, d); };
  const base = $('edit-date').value ? parse($('edit-date').value) : new Date();
  let add = (targetDay - base.getDay() + 7) % 7;
  if (add === 0) add = 7;
  base.setDate(base.getDate() + add);
  $('edit-date').value = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`;
};
$('next-saturday').onclick = () => jumpToWeekday(6);
$('next-sunday').onclick = () => jumpToWeekday(0);
$('activity-form').onsubmit = async event => {
  event.preventDefault();
  const submit = $('save-activity'); submit.disabled = true;
  try {
    // 报名清单不在本页编辑：新建为空，编辑时保留原有报名人（在详情页报名清单管理）。
    const attendees = state.editing?.attendees || [];
    const timeStart = $('edit-time-start').value, timeEnd = $('edit-time-end').value;
    if (timeEnd && !timeStart) { notice('请先填写活动开始时间。'); return; }
    const data = {category_id: state.editing?.category_id || state.category?.id || state.categories[0]?.id || '', title: $('edit-name').value, copy: $('edit-copy').value,
      venue: $('edit-venue').value.trim(), date: $('edit-date').value,
      time: timeStart && timeEnd ? `${timeStart}-${timeEnd}` : timeStart,
      price: $('edit-price').value === '' ? null : Number($('edit-price').value), payee: $('edit-payee').value.trim(),
      poster: state.poster, photos: state.photos, videos: state.videos, attendees};
    const item = await api(state.editing ? `/api/activities/${state.editing.id}` : '/api/activities', json(state.editing ? 'PUT' : 'POST', data));
    location.hash = `activity=${item.id}`; if (state.editing?.id === item.id) route();
  } catch (error) { notice(error.message); }
  finally { submit.disabled = false; }
};
$('new-activity').onclick = () => { location.hash = 'new'; };
$('edit-activity').onclick = () => { location.hash = `edit=${state.activity.id}`; };
$('detail-back').onclick = () => { location.hash = `category=${state.activity.category_id}`; };
$('end-activity').onclick = async () => {
  if (!confirm(`确认结束活动“${state.activity.title}”？结束后活动信息将不可编辑。`)) return;
  try { state.activity = await api(`/api/activities/${state.activity.id}/end`, {method: 'POST'}); renderDetail(state.activity); }
  catch (error) { notice(error.message); }
};
$('delete-activity').onclick = async () => {
  if (!confirm(`删除活动“${state.activity.title}”？`)) return;
  try { const category = state.activity.category_id; await api(`/api/activities/${state.activity.id}`, {method: 'DELETE'}); location.hash = `category=${category}`; } catch (error) { notice(error.message); }
};
$('show-attendees').onclick = () => { attendeesReadOnly = false; attendeesView = 'roster'; renderAttendees(); $('attendees-dialog').showModal(); };
$('toggle-checkin-view').onclick = () => { attendeesView = attendeesView === 'checkin' ? 'roster' : 'checkin'; renderAttendees(); };
$('close-attendees').onclick = () => $('attendees-dialog').close();
$('print-attendees').onclick = () => window.print();
$('add-attendee-detail').onclick = () => openAttendeeEditor();
$('attendee-editor-cancel').onclick = () => $('attendee-editor-dialog').close();
$('attendee-editor-form').onsubmit = async event => {
  event.preventDefault();
  const person = {name: $('attendee-name').value.trim(), career: $('attendee-career').value.trim(),
    note: $('attendee-note').value.trim(), confirmed: false, paid: false, checked_in: false};
  const attendees = [...state.activity.attendees];
  if (editingAttendee === null) attendees.push(person);
  else attendees[editingAttendee] = {...attendees[editingAttendee], ...person};
  const submit = $('attendee-editor-form').querySelector('[type=submit]'); submit.disabled = true;
  try {
    state.activity = await saveAttendees(attendees);
    $('attendee-editor-dialog').close(); renderDetail(state.activity);
  } catch (error) { notice(error.message); }
  finally { submit.disabled = false; }
};
window.addEventListener('hashchange', route);
api('/api/config').then(config => { directConfig = config; }).catch(() => {}).finally(route);
setInterval(() => api('/api/config').then(config => { directConfig = config; }).catch(() => {}), 60 * 60 * 1000);
