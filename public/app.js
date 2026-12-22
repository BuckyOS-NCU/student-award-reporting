const $ = id => document.getElementById(id);
const panel = $('panel');
const loginForm = $('demo-login-form');
const roleSwitch = $('role-switch');
const fmt = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Shanghai' });
const actionLabels = { seeded_demo: '演示样例', created: '新建成果', edited: '保存修改', submitted: '提交审核', approve: '审核通过', return: '退回补充' };
const pageSize = 10;
const channel = 'BroadcastChannel' in window ? new BroadcastChannel(`achievements:${location.pathname}`) : null;
let config, session, fieldOptions, records = [], students = {}, status = '', page = 0, loading = 0, saving = false;
const student = () => session?.role === 'student';
const escape = text => String(text ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const titleOf = r => r.fields[config.types[r.type].fields[0][0]] || `未命名${config.types[r.type].title}`;
const stamp = value => fmt.format(new Date(value));
const latestNote = r => r.history.findLast(e => e.action === 'return' || e.action === 'approve')?.note || '';
const optionList = () => Object.entries(config.types).map(([key, type]) => `<option value="${key}">${escape(type.title)}</option>`).join('');

async function api(path, body, method = body ? 'POST' : 'GET') {
  const atStart = session;
  const headers = {};
  const multipart = body instanceof FormData;
  if (body && !multipart) headers['Content-Type'] = 'application/json';
  if (session && body) headers['X-CSRF-Token'] = session.csrfToken;
  const res = await fetch(`./api/${path}`, { method, headers, body: multipart ? body : body && JSON.stringify(body), credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    if (atStart && atStart === session && (res.status === 401 || data.code === 'REQUEST_REJECTED')) signOutView(data.message);
    throw Object.assign(new Error(data.message || (res.status === 413 ? '提交内容过大，请缩小文件后重试。' : '请求未完成，请刷新后重试。')), { status: res.status });
  }
  return /^(export|proofs)\//.test(path) ? res : res.json();
}
async function download(path, fallback) {
  const res = await api(path);
  const file = res.headers.get('content-disposition')?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = file ? decodeURIComponent(file) : fallback;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
function notify(text = '', error = false) {
  $('message').hidden = !text;
  $('message').textContent = text;
  $('message').classList.toggle('error', error);
}
function concealPassword() {
  if (!$('demo-password') || !$('reveal')) return;
  $('demo-password').type = 'password';
  $('reveal').textContent = '显示';
  $('reveal').setAttribute('aria-label', '显示密码');
}
function signOutView(message = '') {
  session = null;
  fieldOptions = null;
  loading++;
  records = [];
  students = {};
  if (panel.open) panel.close();
  for (const id of ['identity', 'scope', 'record-list', 'panel-body', 'panel-actions', 'filters', 'panel-title', 'panel-error']) {
    if ($(id)) $(id).replaceChildren();
  }
  $('workspace').hidden = $('logout').hidden = $('identity').hidden = roleSwitch.hidden = true;
  $('login').hidden = false;
  if ($('login-error')) $('login-error').textContent = message;
  if (loginForm) loginForm.reset();
  concealPassword();
  notify();
}
async function showWorkspace(identity) {
  session = identity;
  fieldOptions = null;
  $('main-action').disabled = student();
  $('login').hidden = true;
  $('workspace').hidden = $('logout').hidden = $('identity').hidden = false;
  const roleLabel = identity.roleLabel ? ` · ${identity.roleLabel}` : '';
  $('identity').textContent = identity.businessTest && identity.testPersona
    ? `${identity.displayName}${roleLabel} · 验收模拟` : `${identity.displayName}${roleLabel}`;
  const exporter = identity.role === 'exporter';
  $('workspace-title').textContent = student() ? '我的成果' : exporter ? '统计导出' : '成果审核';
  const ownInfo = `${identity.displayName}${roleLabel}${identity.studentNo ? ` · ${identity.studentNo}` : ''}`;
  $('scope').textContent = student() ? ownInfo : `${ownInfo} · 当前测试服务的${exporter ? '统计和导出记录' : '全部提交记录'}`;
  $('main-action').textContent = student() ? '＋ 新增成果' : '导出报表';
  $('search').placeholder = student() ? '搜索成果名称' : '搜索成果名称、姓名或学号';
  $('search').value = '';
  $('type-filter').innerHTML = '<option value="">全部类型</option>' + optionList();
  status = student() ? '' : 'submitted';
  page = 0;
  records = [];
  $('record-list').textContent = '正在加载…';
  roleSwitch.hidden = !(identity.identity === 'superadmin' && identity.businessTest);
  await refresh();
}
async function refresh() {
  if (!session) return;
  const ticket = ++loading;
  $('refresh').disabled = true;
  try {
    const data = await api(student() ? (fieldOptions ? 'records' : 'records?include=fieldOptions') : 'reviews?scope=all');
    if (ticket !== loading) return;
    if (student()) {
      fieldOptions ??= data.fieldOptions;
      if (!fieldOptions) throw new Error('填报选项未加载，请刷新页面。');
      $('main-action').disabled = false;
    }
    records = data.records;
    students = data.students ?? {};
    draw();
  } catch (e) {
    if (ticket === loading) {
      notify(`未能刷新列表。${e.message}`, true);
      if (!records.length) $('record-list').replaceChildren();
    }
  } finally { if (ticket === loading) $('refresh').disabled = false; }
}
function draw() {
  const term = $('search').value.toLowerCase().trim();
  const type = $('type-filter').value;
  const matches = records.filter(r => {
    const profile = students[r.ownerSubject];
    return (!type || type === r.type) && [titleOf(r), profile?.displayName, profile?.studentNo].some(x => x?.toLowerCase().includes(term));
  });
  const tabs = student() ? ['', 'draft', 'submitted', 'returned', 'approved'] : ['submitted', 'returned', 'approved', ''];
  $('filters').innerHTML = tabs.map(key => `<button data-status="${key}" aria-pressed="${key === status}">${config.statusLabels[key] || '全部'}<span>${key ? matches.filter(r => key === r.status).length : matches.length}</span></button>`).join('');
  const list = status ? matches.filter(r => r.status === status) : matches;
  const total = Math.ceil(list.length / pageSize);
  page = Math.min(Math.max(total - 1, 0), Math.max(0, page));
  const items = list.slice(page * pageSize, (page + 1) * pageSize);
  $('record-list').innerHTML = items.map(r => {
    const profile = students[r.ownerSubject];
    const review = session.role === 'counselor' && ['submitted', 'approved'].includes(r.status);
    const label = review ? '审核' : student() && r.status === 'draft' ? '编辑' : student() && r.status === 'returned' ? '补充修改' : '查看详情';
    const note = r.status === 'returned' ? latestNote(r) : '';
    return `<article class="row"><div class="row-main"><h3 class="title">${escape(titleOf(r))}</h3>
      <div class="row-meta">${profile ? `<span>${escape(profile.displayName)} · ${escape(profile.studentNo)}</span>` : ''}<span>${escape(config.types[r.type].title)}</span>${r.proof ? '<span class="proof-tag">已附 PDF</span>' : ''}<span>更新于 ${stamp(r.updatedAt)}</span></div>
      ${note ? `<p class="reason">退回原因　${escape(note)}</p>` : ''}</div>
      <span class="chip ${r.status}">${config.statusLabels[r.status]}</span><button class="${review ? 'primary' : 'quiet'}" data-record="${escape(r.id)}">${label}</button></article>`;
  }).join('') || `<p class="empty">${term || type ? '没有符合筛选条件的成果。' : !student() && status === 'submitted' ? '暂无待审核成果。学生提交后，记录会出现在这里。' : student() && !records.length ? '还没有成果，点击“新增成果”开始填报。' : '当前状态下暂无成果。'}</p>`;
  $('pager').hidden = total < 2;
  $('page-label').textContent = `共 ${list.length} 条　${page + 1} / ${total}`;
  $('prev').disabled = page === 0;
  $('next').disabled = page >= total - 1;
}
function dialog(title, content, buttons) {
  $('panel-title').textContent = title;
  $('panel-body').innerHTML = content;
  $('panel-error').textContent = '';
  $('panel-actions').replaceChildren();
  for (const [label, cls, handler] of buttons) {
    const btn = document.createElement('button');
    btn.textContent = label;
    btn.className = cls;
    btn.addEventListener('click', () => perform(handler));
    $('panel-actions').append(btn);
  }
  panel.showModal();
  panel.scrollTop = 0;
}
async function perform(handler) {
  if (saving) return;
  saving = true;
  const buttons = panel.querySelectorAll('button:enabled');
  buttons.forEach(b => b.disabled = true);
  $('panel-error').textContent = '';
  try { await handler(); }
  catch (e) {
    if (!panel.open) return;
    $('panel-error').textContent = e.message;
    const editing = document.activeElement?.closest('#record-form');
    (editing ? document.activeElement : $('panel-error')).scrollIntoView({ block: 'nearest' });
    if (e.status === 409) await refresh();
  } finally {
    buttons.forEach(b => b.disabled = false);
    saving = false;
  }
}
function history(r) {
  return `<div class="history"><h3>处理记录</h3><ol>${r.history.map(e => `<li><time>${stamp(e.at)}</time>　${escape(actionLabels[e.action] ?? '更新')}${e.note ? `　${escape(e.note)}` : ''}</li>`).join('')}</ol></div>`;
}
async function done(message, nextStatus) {
  if (!session) return;
  panel.close();
  if (nextStatus !== undefined) {
    status = nextStatus;
    $('search').value = $('type-filter').value = '';
    page = 0;
  }
  notify(message);
  await refresh();
}
function displayFields(type) {
  const { fields } = config.types[type];
  // The export template has its own column order. Only move the type on screen.
  if (type !== 'competition') return fields;
  return [fields.find(([key]) => key === 'competitionType'), ...fields.filter(([key]) => key !== 'competitionType')];
}
const normalized = value => value.normalize('NFKC').toLowerCase().trim();
const otherCompetitionType = '其他';
function containsInOrder(name, term) {
  let offset = 0;
  for (const char of term) {
    const index = name.indexOf(char, offset);
    if (index < 0) return false;
    offset = index + char.length;
  }
  return true;
}
function matchingOptions(options, query) {
  const terms = normalized(query).split(/\s+/);
  if (!terms[0]) return options;
  const direct = [], fuzzy = [];
  for (const option of options) {
    const name = normalized(option);
    if (terms.every(term => name.includes(term))) direct.push(option);
    else if (terms.every(term => containsInOrder(name, term))) fuzzy.push(option);
  }
  // Prefer literal keywords (including abbreviations) over scattered characters.
  return direct.length ? direct : fuzzy;
}
function choiceMarkup(key, label, value, required) {
  const prompts = {
    competitionType: '点选或搜索竞赛类型',
    competitionName: '点选或搜索竞赛名称',
    indexing: '点选或搜索收录情况',
    category: '点选或搜索类别',
    eventCategory: '点选或搜索赛事类别',
    awardLevel: '点选或搜索获奖等级'
  };
  return `<div class="choice${key === 'competitionName' ? ' wide' : ''}">
    <label class="label" for="pick-${key}">${label}</label>
    <div class="picker">
      <input id="pick-${key}" name="${key}" value="${value}" maxlength="2000" type="search"
        role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="choices-${key}"
        aria-describedby="hint-${key}" aria-required="${required}" autocomplete="off" spellcheck="false" placeholder="${prompts[key] || '点选或搜索列表选项'}">
      <div class="choice-list" id="choices-${key}" role="listbox" aria-label="${label}" hidden></div>
    </div>
    <div id="hint-${key}" class="choice-hint" aria-live="polite"></div>
  </div>`;
}
function setupChoice(key, label, options, onChange, allowFree = () => false) {
  const input = $('pick-' + key);
  const list = $('choices-' + key);
  const hint = $('hint-' + key);
  let matches = [], active = -1;
  function valid() {
    return !input.value.trim() || allowFree() || options().includes(input.value.trim());
  }
  function check() {
    const invalid = !valid();
    input.setAttribute('aria-invalid', String(invalid));
    const clipped = key === 'competitionName' && input.value && input.scrollWidth > input.clientWidth;
    hint.textContent = invalid ? `请从列表中重新选择${label}。` : clipped ? input.value : '';
    hint.classList.toggle('error', invalid);
    return !invalid;
  }
  function close() {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    active = -1;
  }
  function highlight(index) {
    if (active >= 0) list.children[active].classList.remove('active');
    active = index;
    const item = list.children[active];
    item.classList.add('active');
    input.setAttribute('aria-activedescendant', item.id);
    if (item.offsetTop < list.scrollTop) list.scrollTop = item.offsetTop;
    else if (item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = item.offsetTop + item.offsetHeight - list.clientHeight;
    }
  }
  function open(query = '') {
    if (input.disabled) return;
    if (allowFree()) {
      close();
      return;
    }
    active = -1;
    input.removeAttribute('aria-activedescendant');
    matches = matchingOptions(options(), query);
    list.innerHTML = matches.map((value, i) =>
      `<div role="option" id="item-${key}-${i}" data-index="${i}" aria-selected="${input.value === value}">${escape(value)}</div>`
    ).join('') || '<div class="no-match" role="status">未找到匹配项，请更换关键词</div>';
    const rect = input.getBoundingClientRect();
    const above = rect.top - panel.querySelector('.dialog-head').getBoundingClientRect().bottom;
    const below = $('panel-actions').getBoundingClientRect().top - rect.bottom;
    list.classList.toggle('above', below < 205 && above > below);
    list.style.maxHeight = Math.max(80, Math.min(238, Math.max(above, below) - 10)) + 'px';
    list.hidden = false;
    list.scrollTop = 0;
    input.setAttribute('aria-expanded', 'true');
    const current = matches.indexOf(input.value);
    if (current >= 0) highlight(current);
  }
  function choose(index) {
    input.value = matches[index];
    $('panel-error').textContent = '';
    close();
    check();
    onChange?.();
    input.setSelectionRange(0, 0);
    input.scrollLeft = 0;
  }
  input.onfocus = () => {
    open();
    input.select();
  };
  input.onclick = () => {
    if (list.hidden) {
      open();
      input.select();
    }
  };
  input.oninput = () => {
    hint.textContent = '';
    input.removeAttribute('aria-invalid');
    onChange?.();
    open(input.value);
  };
  input.onblur = () => { close(); check(); };
  input.onkeydown = event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && !list.hidden) {
      event.preventDefault();
      close();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (list.hidden) open(valid() ? '' : input.value);
      if (!matches.length) return;
      const down = event.key === 'ArrowDown';
      highlight(active < 0 ? (down ? 0 : matches.length - 1) : (active + (down ? 1 : -1) + matches.length) % matches.length);
    } else if (event.key === 'Enter' && !list.hidden) {
      event.preventDefault();
      if (active >= 0 || matches.length === 1) choose(Math.max(active, 0));
    }
  };
  // Keep focus on the input when choosing, while allowing touch scrolling in long lists.
  list.onmousedown = event => event.preventDefault();
  list.onclick = event => {
    const item = event.target.closest('[role=option]');
    if (item) choose(Number(item.dataset.index));
  };
  check();
  return { input, check };
}
function proofSize(size) {
  return size >= 1048576 ? `${(size / 1048576).toFixed(1)} MB` : `${Math.ceil(size / 1024)} KB`;
}
function proofSummary(proof, pending) {
  return `<div class="proof-file">
    <span class="pdf-mark">PDF</span>
    <div class="proof-name">${escape(proof.name)}<small>${proofSize(proof.size)}${pending ? ' · 保存或提交时上传' : ''}</small></div>
  </div>`;
}
function proofDownload(record) {
  return perform(() => download(`proofs/${encodeURIComponent(record.id)}?version=${record.version}`, record.proof.name));
}
function edit(record) {
  const returned = record?.status === 'returned';
  const drafts = {};
  // Undefined keeps the saved PDF, null removes it, a File adds or replaces it.
  const uploads = new Map();
  let selected = record?.type || 'competition';
  let choices;
  function renderProof() {
    const pending = uploads.get(selected);
    const proof = pending === undefined ? record?.proof : pending;
    $('proof-upload').value = '';
    $('proof-error').textContent = '';
    $('proof-info').innerHTML = proof ? proofSummary(proof, pending) :
      `<span class="proof-help">${pending === null ? '保存后将移除原文件。' : `每条成果限 1 份 PDF，最大 ${config.proofMaxMB} MB`}</span>`;
    $('pick-proof').textContent = proof ? '更换 PDF' : '选择 PDF';
    $('download-proof').hidden = !proof || pending !== undefined;
    $('remove-proof').hidden = !proof;
    $('restore-proof').hidden = !record?.proof || pending === undefined;
  }
  function selectProof(file) {
    if (file && (!/\.pdf$/i.test(file.name) || !['application/pdf', 'application/octet-stream', ''].includes(file.type))) {
      $('proof-error').textContent = '仅支持 PDF 格式，请重新选择。';
    } else if (file && (!file.size || file.size > config.proofMaxMB * 1048576)) {
      $('proof-error').textContent = file.size ? `文件超过 ${config.proofMaxMB} MB，请压缩后重试。` : '不能上传空文件。';
    } else {
      uploads.set(selected, file);
      $('panel-error').textContent = '';
      renderProof();
      return;
    }
    $('proof-upload').value = '';
    $('proof-error').scrollIntoView({ block: 'nearest' });
  }
  const values = () => Object.fromEntries(Array.from($('record-form').elements, field => [field.name, field.value]));
  function fields() {
    const data = drafts[selected] || record?.fields || {};
    const title = config.types[selected].fields[0][0];
    const competition = selected === 'competition';
    $('entry-grid').classList.toggle('competition', competition);
    $('panel-error').textContent = '';
    const groups = fieldOptions.competitions;
    const group = () => $('pick-competitionType').value.trim();
    const names = () => Object.hasOwn(groups, group()) ? groups[group()] : [];
    const other = () => group() === otherCompetitionType;
    const sources = new Map(Object.entries(fieldOptions[selected] || {}).map(([key, list]) => [key, () => list]));
    if (competition) {
      sources.set('competitionType', () => [...Object.keys(groups), otherCompetitionType]);
      sources.set('competitionName', names);
    }
    const definitions = displayFields(selected);
    $('record-form').innerHTML = definitions.map(([key, name]) => {
      const wide = key === title || key === 'notes';
      const required = config.requireTitle && (key === title || key === 'competitionType');
      const caption = escape(name) + (required ? '（提交必填）' : '');
      const value = escape(data[key]);
      if (sources.has(key)) return choiceMarkup(key, caption, value, required);
      const label = `<span class="label">${caption}</span>`;
      return `<label${wide ? ' class="wide"' : ''}>${label}${key === 'notes' ? `<textarea maxlength="2000" name="${key}">${value}</textarea>` : `<input name="${key}" value="${value}" maxlength="2000" autocomplete="off">`}</label>`;
    }).join('');
    let previous = competition && group();
    function updateCompetition() {
      const name = $('pick-competitionName');
      const count = names().length;
      if (group() !== previous) {
        name.value = '';
        choices.get('competitionName').check();
        previous = group();
      }
      name.disabled = !count && !other();
      name.placeholder = other() ? '请填写目录外的竞赛名称' : count ? `共 ${count} 项，搜关键词或简称` : '请先选择竞赛类型';
    }
    choices = new Map();
    for (const [key, label] of definitions) {
      if (sources.has(key)) choices.set(key, setupChoice(key, label, sources.get(key), key === 'competitionType' ? updateCompetition : null, key === 'competitionName' ? other : undefined));
    }
    if (competition) updateCompetition();
    renderProof();
  }
  async function save(submit) {
    const data = values();
    const [key, name] = config.types[selected].fields[0];
    for (const [field, choice] of choices) {
      if ((field === 'competitionType' && !data[field].trim() && ((submit && config.requireTitle) || data.competitionName.trim())) || !choice.check()) {
        choice.input.focus();
        throw new Error(field === 'competitionType' ? '请先选择竞赛类型。' : '请从下拉列表选择完整选项，再保存。');
      }
    }
    if (submit && config.requireTitle && !data[key].trim()) {
      $('record-form').elements.namedItem(key).focus();
      throw new Error(`提交前请${choices.has(key) ? '选择' : '填写'}${name}。`);
    }
    const pending = uploads.get(selected);
    const hasProof = pending === undefined ? record?.proof : pending;
    if (submit && config.requireProof && !hasProof) throw new Error('提交前请上传 PDF 证明材料。');
    if (!hasProof && Object.values(data).every(v => !v.trim())) throw new Error('请先填写成果信息。');
    const body = { fields: data, submit, ...(record ? { version: record.version } : { type: selected }) };
    if (pending === null && record?.proof) body.removeProof = true;
    let payload = body;
    const grid = $('entry-grid');
    const progress = $('proof-progress');
    if (pending) {
      payload = new FormData();
      payload.append('record', JSON.stringify(body));
      payload.append('proof', pending);
      progress.textContent = '正在上传并校验 PDF，请稍候…';
    }
    grid.inert = true;
    try {
      const result = record ? await api(`records/${encodeURIComponent(record.id)}`, payload, 'PATCH') : await api('records', payload);
      await done(submit ? '已提交，等待辅导员审核。其他成果可继续点“新增成果”填报。' : returned ? '修改已保存，重新提交后辅导员可见。' : '草稿已保存。', result.record.status);
    } finally {
      grid.inert = false;
      progress.textContent = '';
    }
  }
  dialog(returned ? '补充修改' : record ? '编辑草稿' : '新增成果', `
    ${returned ? `<p class="reason">退回原因　${escape(latestNote(record) || '请核对填报内容。')}</p>` : ''}
    <div class="form-grid" id="entry-grid">
      <label class="type-box"><span class="label">成果类型</span><select id="type-select" ${record ? 'disabled' : ''}>${optionList()}</select></label>
      <form id="record-form" method="dialog"></form>
    </div>
    <section class="proof" aria-labelledby="proof-label">
      <h3 id="proof-label" class="label">证明材料${config.requireProof ? '（提交必填）' : '（选填）'}</h3>
      <div class="proof-box">
        <div id="proof-info" aria-live="polite"></div>
        <div class="proof-actions">
          <input id="proof-upload" type="file" accept=".pdf,application/pdf" aria-label="选择 PDF 证明材料" hidden>
          <button type="button" id="download-proof" class="text-btn" hidden>下载</button>
          <button type="button" id="restore-proof" class="text-btn" hidden>恢复原件</button>
          <button type="button" id="remove-proof" class="text-btn" hidden>移除</button>
          <button type="button" id="pick-proof" class="quiet">选择 PDF</button>
        </div>
      </div>
      <p id="proof-error" class="error" role="alert"></p>
      <p id="proof-progress" role="status"></p>
    </section>
    <p class="muted">填报人　${escape(session.displayName)} · ${escape(session.studentNo)}</p>${record ? history(record) : ''}`,
    [[returned ? '保存修改' : '保存草稿', 'quiet', () => save(false)], [returned ? '重新提交' : '保存并提交', 'primary', () => save(true)]]);
  $('record-form').onsubmit = event => event.preventDefault();
  $('record-form').oninput = () => { $('panel-error').textContent = ''; };
  $('pick-proof').onclick = () => $('proof-upload').click();
  $('proof-upload').onchange = e => { if (e.target.files[0]) selectProof(e.target.files[0]); };
  $('download-proof').onclick = () => proofDownload(record);
  $('remove-proof').onclick = () => selectProof(record?.proof ? null : undefined);
  $('restore-proof').onclick = () => selectProof(undefined);
  $('type-select').value = selected;
  $('type-select').onchange = () => { drafts[selected] = values(); selected = $('type-select').value; fields(); };
  fields();
}
function details(r) {
  const review = session.role === 'counselor' && ['submitted', 'approved'].includes(r.status);
  const profile = student() ? session : students[r.ownerSubject];
  const definition = config.types[r.type];
  const entries = displayFields(r.type).map(([key, label]) => `<div${key === definition.fields[0][0] || key === 'competitionType' || key === 'notes' ? ' class="wide"' : ''}><dt>${escape(label)}</dt><dd>${escape(r.fields[key] || '—')}</dd></div>`).join('');
  async function decide(action) {
    const note = $('review-note').value.trim();
    if (config.requireReturnNote && action === 'return' && !note) {
      $('review-note').focus();
      throw new Error('请说明退回原因，方便学生补充。');
    }
    await api(`reviews/${encodeURIComponent(r.id)}`, { action, note, version: r.version });
    await done(action === 'approve' ? '已审核通过。' : '已退回，学生可以查看审核意见。');
  }
  const reviewButtons = r.status === 'approved'
    ? [['退回补充', 'return-btn', () => decide('return')], ['关闭', 'quiet', () => panel.close()]]
    : [['退回补充', 'return-btn', () => decide('return')], ['审核通过', 'primary', () => decide('approve')]];
  dialog(review ? '审核成果' : '成果详情', `
    <p class="muted">${escape(profile.displayName)} · ${escape(profile.studentNo)}　${escape(definition.title)}　<span class="chip ${r.status}">${config.statusLabels[r.status]}</span></p>
    <dl>${entries}</dl>
    ${r.proof ? `<section class="proof"><h3 class="label">证明材料</h3>
      <div class="proof-box">${proofSummary(r.proof, false)}<button type="button" class="quiet" id="download-proof">下载 PDF</button></div>
    </section>` : review ? '<p class="muted">证明材料　未上传</p>' : ''}
    ${history(r)}
    ${review ? `<div class="review-input"><label class="label" for="review-note">审核意见${config.requireReturnNote ? '（退回必填）' : ''}</label><textarea id="review-note" maxlength="2000" placeholder="如需退回，请说明应补充或修改的内容"></textarea></div>` : ''}`,
    review ? reviewButtons : [['关闭', 'quiet', () => panel.close()]]);
  if (r.proof) $('download-proof').onclick = () => proofDownload(r);
}
function exportsView() {
  const names = config.exportStatuses.map(k => config.statusLabels[k]).join('、');
  const rows = Object.entries(config.types).map(([key, type]) => {
    const count = records.filter(r => r.type === key && config.exportStatuses.includes(r.status)).length;
    return `<div class="download"><div>${escape(type.title)}<p class="muted">${count} 条 · 原模板 ${type.fields.length + 3} 列</p></div><button class="quiet" data-export="${key}">下载 Excel</button></div>`;
  }).join('');
  dialog('导出报表', `<p class="muted">导出当前测试服务中状态为“${names}”的记录。列表筛选不影响导出范围。</p>${rows}`, [['完成', 'quiet', () => panel.close()]]);
  for (const button of panel.querySelectorAll('[data-export]')) {
    button.onclick = () => perform(() => download(`export/${button.dataset.export}`, '成果报表.xlsx'));
  }
}
$('main-action').onclick = () => student() ? edit() : exportsView();
$('role-switch').onclick = () => {
  const choices = [
    ['学生填报', 'student', '以验收模拟学生身份填写和提交记录'],
    ['辅导员审核', 'counselor', '以验收模拟辅导员身份退回或通过记录'],
    ['统计导出', 'exporter', '只查看统计队列并导出 Excel']
  ];
  dialog('切换验收模拟身份', '<p class="muted">切换只影响本系统测试权限，不改变学校统一认证身份。</p>', choices.map(([label, role, hint]) => [label, 'quiet', async () => {
    const next = await api(`role-switch?role=${role}`, {}, 'POST');
    panel.close();
    await showWorkspace(next);
    notify(`${hint}。`);
  }]));
};
$('refresh').onclick = () => { notify(); void refresh(); };
$('filters').onclick = e => {
  const button = e.target.closest('[data-status]');
  if (button) { status = button.dataset.status; page = 0; draw(); }
};
$('search').oninput = $('type-filter').onchange = () => { page = 0; draw(); };
$('next').onclick = () => { page++; draw(); };
$('prev').onclick = () => { page--; draw(); };
$('record-list').onclick = e => {
  const row = records.find(r => r.id === e.target.closest('[data-record]')?.dataset.record);
  if (row) student() && ['returned', 'draft'].includes(row.status) ? edit(row) : details(row);
};
$('close-dialog').onclick = () => panel.close();
panel.oncancel = e => { if (saving) e.preventDefault(); };
panel.onclose = () => { if (!panel.open) { $('panel-body').replaceChildren(); $('panel-actions').replaceChildren(); } };
$('reveal').onclick = () => {
  if ($('demo-password').type !== 'password') return concealPassword();
  $('demo-password').type = 'text';
  $('reveal').textContent = '隐藏';
  $('reveal').setAttribute('aria-label', '隐藏密码');
};
$('fill-password').onclick = () => { $('demo-password').value = config.passwordHint; $('demo-password').focus(); };
if (loginForm) loginForm.onchange = e => { if (e.target.name === 'account') { $('demo-password').value = ''; $('login-error').textContent = ''; concealPassword(); } };
if (loginForm) loginForm.onsubmit = async e => {
  e.preventDefault();
  const btn = loginForm.querySelector('[type=submit]');
  if (btn.disabled) return;
  btn.disabled = true;
  $('login-error').textContent = '';
  try {
    const identity = await api('demo/login', { account: loginForm.elements.namedItem('account').value, password: $('demo-password').value });
    $('demo-password').value = '';
    channel?.postMessage('changed');
    await showWorkspace(identity);
  } catch (e) { $('login-error').textContent = e.message; }
  finally { btn.disabled = false; }
};
$('logout').onclick = async () => {
  try {
    await api('logout', {});
    signOutView();
    channel?.postMessage('changed');
  } catch (e) { if (session) notify(`未能退出。${e.message}`, true); }
};
if (channel) channel.onmessage = () => { if (session) signOutView('另一页已切换账号，请刷新后继续。'); };
try {
  config = await api('config');
  $('environment').textContent = config.mode === 'demo' ? '本地演示' : config.mode === 'trial' ? '隔离测试' : '等待接入';
  if (config.mode === 'sso') $('startup').textContent = '学校统一认证尚未接入，演示登录已关闭。';
  else {
    $('startup').hidden = true;
    if (config.mode === 'sso-trial') {
      $('environment').textContent = '业务测试';
      document.querySelector('footer').textContent = '南昌大学学生成果填报系统 · 统一认证业务测试';
      $('workspace-note').textContent = '当前为业务测试，提交内容保存在成果测试服务，仅用于流程验收。';
      loginForm?.closest('.signin')?.replaceChildren(Object.assign(document.createElement('div'), { innerHTML: `
        <h2>学校统一认证体验</h2>
        <p class="muted">使用学校账号登录后，填写本人获奖信息并提交审核。</p>
        <a class="primary login-button" href="./api/auth/login">前往学校统一认证</a>
        <p class="notice">请只在 iaa.ncu.edu.cn 页面输入学校账号和密码。</p>` }));
    } else {
      $('password-hint').hidden = !config.passwordHint;
      $('password-example').textContent = config.passwordHint ?? '';
    }
    const restored = config.session;
    delete config.session;
    if (restored) await showWorkspace(restored);
    else signOutView();
  }
} catch { $('startup').textContent = '未能连接成果服务，请稍后刷新。'; }
