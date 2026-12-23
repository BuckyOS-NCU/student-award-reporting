import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuth, demoRoster } from './auth.js';
import { achievementTypes, cleanFields, fieldOptions } from './catalog.js';
import { makeWorkbook } from './export.js';
import { proofStore, readSubmission } from './proofs.js';
import { JsonStore } from './store.js';
import { createSchoolLogin } from './sso.js';
import { createCounselorDirectory } from './counselor-directory.js';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const assets = new Map([
  ['/', ['index.html', 'text/html']], ['/index.html', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']], ['/styles.css', ['styles.css', 'text/css']],
  ['/campus.svg', ['campus.svg', 'image/svg+xml']], ['/mark.svg', ['mark.svg', 'image/svg+xml']]
]);
const schoolAssets = new Map([
  ['/', ['sso.html', 'text/html']], ['/index.html', ['sso.html', 'text/html']],
  ['/sso.js', ['sso.js', 'text/javascript']], ['/sso.css', ['sso.css', 'text/css']],
  ...['/styles.css', '/campus.svg', '/mark.svg'].map(path => [path, assets.get(path)])
]);
const statusLabels = { draft: '草稿', submitted: '待审核', returned: '已退回', approved: '已通过' };
const visibleToCounselor = ['submitted', 'returned', 'approved'];
const types = Object.fromEntries(Object.entries(achievementTypes).map(([key, { title, fields }]) => [key, { title, fields }]));

function fail(status, message, code = 'REQUEST_ERROR') {
  throw Object.assign(new Error(message), { status, code });
}
function json(res, status, value, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(value));
}
function sessionView({ role, displayName, studentNo, account, csrfToken }) {
  return { role, displayName, studentNo: studentNo ?? null, account, csrfToken, demo: true, warning: '演示身份，不是学校统一认证账号' };
}
function fieldsFor(type, input) {
  try { return cleanFields(type, input); }
  catch (error) { fail(400, error.message, 'INVALID_RECORD'); }
}
function validSubmission(type, fields, requireTitle) {
  const [key, label] = achievementTypes[type].fields[0];
  if (requireTitle && !fields[key]?.trim()) fail(400, `提交前请填写${label}。`, 'TITLE_REQUIRED');
}
// Only a previously submitted version may be seen while the student edits a return.
function reviewCopy(row) {
  if (row.status !== 'returned' || !row.lastReview) return row;
  const { lastReview, proof, ...copy } = row;
  const { historyLength, ...snapshot } = lastReview;
  return { ...copy, ...snapshot, history: row.history.slice(0, historyLength) };
}
function recordView(row, role) {
  const { proof, lastReview, ...visible } = row;
  if (proof && role !== 'exporter') visible.proof = { name: proof.name, size: proof.size };
  return visible;
}
function checkVersion(record, body) {
  if (body.version !== record.version) fail(409, '该记录已更新，请刷新后核对最新内容。', 'VERSION_CONFLICT');
}

export async function createApp({
  mode = process.env.APP_MODE || 'demo',
  dataPath = resolve(projectRoot, process.env.DATA_PATH || `data/${mode}-records.json`),
  templateDirectory = resolve(projectRoot, process.env.TEMPLATE_DIRECTORY || '资料/报表模板'),
  exportStatuses = (process.env.DEMO_EXPORT_STATUSES || 'approved').split(',').map(s => s.trim()),
  requireTitle = process.env.DEMO_REQUIRE_TITLE !== 'false',
  requireProof = process.env.REQUIRE_PROOF === 'true',
  proofMaxMB = Number(process.env.PROOF_MAX_MB || 10),
  requireReturnNote = process.env.DEMO_REQUIRE_RETURN_NOTE !== 'false',
  allowIsolationTestAccount = false,
  cookiePath = process.env.COOKIE_PATH || '/', secureCookie = process.env.COOKIE_SECURE === 'true',
  publicOrigin = process.env.PUBLIC_ORIGIN, now = Date.now,
  ssoEnv = process.env, exchangeFetch = globalThis.fetch, relationFetch = globalThis.fetch,
  passwords = { student: process.env.TRIAL_STUDENT_PASSWORD, counselor: process.env.TRIAL_COUNSELOR_PASSWORD }
} = {}) {
  if (!exportStatuses.length || exportStatuses.some(s => !visibleToCounselor.includes(s))) throw new Error('导出状态仅允许已提交、已退回或已通过');
  if (!Number.isSafeInteger(proofMaxMB) || proofMaxMB < 1 || proofMaxMB > 50) throw new Error('证明材料大小限制必须在 1 至 50 MB 之间');
  const ssoTrial = mode === 'sso-trial';
  const roster = mode === 'sso' || ssoTrial ? null : demoRoster(mode === 'demo' && allowIsolationTestAccount);
  const auth = mode === 'sso' || ssoTrial ? null : createAuth({ mode, roster, cookiePath, secureCookie, publicOrigin, passwords, now });
  const counselorDirectory = createCounselorDirectory({ env: ssoEnv, fetchImpl: relationFetch, now });
  const store = mode === 'sso' ? null : await JsonStore.open(dataPath, { seed: ssoTrial ? { records: [] } : undefined });
  const list = () => store.list();
  const proofs = proofStore(dataPath);
  if (store) await proofs.reconcile(store.list());
  const config = { mode, types, statusLabels, requireTitle, requireProof, proofMaxMB, requireReturnNote, exportStatuses, passwordHint: auth?.passwordHint };
  let school = null;
  if (mode === 'sso' || ssoTrial) {
    school = createSchoolLogin({
      publicOrigin, cookiePath, secureCookie, now, ssoEnv, exchangeFetch,
      businessEnabled: ssoTrial,
      businessConfig: ssoTrial ? config : null,
      relationshipEnabled: counselorDirectory.ready
    });
  }

  async function handle(request, response) {
    const { method } = request;
    const url = new URL(request.url, 'http://localhost');
    const path = url.pathname;
    if (!path.startsWith('/api/')) {
      const file = (school && !ssoTrial ? schoolAssets : assets).get(path);
      if (!file) fail(404, '文件不存在。');
      if (!['GET', 'HEAD'].includes(method)) fail(405, '不支持的请求。');
      const bytes = await readFile(resolve(projectRoot, 'public', file[0]));
      response.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8` });
      return response.end(bytes);
    }
    if (path === '/api/health' && method === 'GET') return json(response, 200, { ok: true, service: 'student-achievement-reporting', mode, demoData: mode === 'demo' });
    const ssoBusinessPath = ssoTrial && path.startsWith('/api/') &&
      !['/api/config', '/api/session', '/api/logout', '/api/role-switch', '/api/auth/login', '/api/auth/callback'].includes(path) &&
      !path.startsWith('/api/demo/');
    if (school && (!ssoBusinessPath || !school.currentSession(request))) return school(request, response, url, json);
    if (path === '/api/config' && method === 'GET') {
      const { session } = auth.identify(request);
      return json(response, 200, { ...config, session: session ? sessionView(session) : null });
    }
    if (['/api/auth/login', '/api/auth/callback'].includes(path)) fail(503, '学校统一认证尚未接入。', 'SSO_NOT_CONFIGURED');
    let session, token;
    if (ssoBusinessPath) {
      session = school.currentBusinessSession(request);
      if (!session) fail(401, '请先通过学校统一身份认证。', 'NO_SESSION');
    } else ({ session, token } = auth.identify(request));
    if (path === '/api/demo/login' && method === 'POST') {
      if (!auth.originMatches(request)) fail(403, '登录来源不匹配。', 'ORIGIN_REJECTED');
      const result = auth.login(request, (await readSubmission(request)).body, token);
      if (result.error) fail(result.error, result.message, 'INVALID_DEMO_CREDENTIALS');
      return json(response, 200, sessionView(result.session), { 'Set-Cookie': result.cookie });
    }
    if (!session) fail(401, '会话已失效，请重新登录。', 'NO_SESSION');
    if (path === '/api/session' && method === 'GET') return json(response, 200, sessionView(session));
    const isWrite = !['GET', 'HEAD'].includes(method);
    if (isWrite && (!((ssoBusinessPath ? school.originMatches(request) : auth.originMatches(request))) ||
        request.headers['x-csrf-token'] !== session.csrfToken)) fail(403, '登录状态已变化，请刷新页面。', 'REQUEST_REJECTED');
    if (path === '/api/logout' && method === 'POST') return json(response, 200, { ok: true }, { 'Set-Cookie': auth.logout(token) });
    const isStudent = session.role === 'student';
    const review = path.match(/^\/api\/reviews(?:\/([^/]+))?$/);
    const item = path.match(/^\/api\/records(?:\/([^/]+)(\/submit)?)?$/);
    const report = path.match(/^\/api\/export\/([^/]+)$/);
    const proof = path.match(/^\/api\/proofs\/([A-Za-z0-9_-]+)$/);
    if ((item && !isStudent) ||
        (review && !(session.role === 'counselor' || (session.role === 'exporter' && method === 'GET'))) ||
        (report && !['counselor', 'exporter'].includes(session.role))) {
      fail(403, '该账号没有此项权限。', 'ROLE_REQUIRED');
    }
    const isTrialAdmin = ssoBusinessPath && session.identity === 'superadmin' && ['counselor', 'exporter'].includes(session.role);
    const needsCounselorScope = ssoBusinessPath && session.role === 'counselor' && !isTrialAdmin && Boolean(review || report || proof);
    const counselorScope = needsCounselorScope
      ? await counselorDirectory.scopeForCounselor(session.relationKey)
      : null;
    const counselorSubjects = counselorScope?.subjects ?? null;
    const assigned = row => ssoBusinessPath
      ? (isTrialAdmin || counselorSubjects?.has(row.ownerSubject) === true) && visibleToCounselor.includes(row.status)
      : roster.assigned(session, row.ownerSubject) && visibleToCounselor.includes(row.status);
    const view = row => recordView(row, session.role);
    if (method === 'GET' && proof) {
      if (!isStudent && session.role !== 'counselor') fail(403, '该账号不能下载证明材料。', 'ROLE_REQUIRED');
      const row = list().find(r => r.id === proof[1]);
      if (!row || (isStudent ? row.ownerSubject !== session.subject : !assigned(row))) fail(404, '找不到该记录。', 'NOT_FOUND');
      const visible = isStudent ? row : reviewCopy(row);
      if (!visible.proof) fail(404, '该记录没有证明材料。', 'NOT_FOUND');
      if (url.searchParams.get('version') !== String(visible.version)) fail(409, '记录已更新，请刷新后再下载。', 'VERSION_CONFLICT');
      return proofs.download(response, visible.proof);
    }
    if (method === 'GET' && path === '/api/records') {
      const records = list().filter(r => r.ownerSubject === session.subject).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return json(response, 200, { records: records.map(view), fieldOptions: url.searchParams.get('include') === 'fieldOptions' ? fieldOptions : undefined });
    }
    if (method === 'GET' && path === '/api/reviews') {
      const all = list().filter(assigned).map(reviewCopy);
      const records = all.filter(r => url.searchParams.get('scope') === 'all' || r.status === 'submitted').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      const students = {};
      for (const row of records) {
        students[row.ownerSubject] = counselorScope?.students.get(row.ownerSubject)
          ?? { displayName: '认证学生', studentNo: '认证主体' };
      }
      return json(response, 200, { records: records.map(view), students });
    }
    if (method === 'GET' && report) {
      const type = report[1];
      if (!Object.hasOwn(achievementTypes, type)) fail(404, '成果类别不存在。');
      const rows = list().filter(r => r.type === type && assigned(r) && exportStatuses.includes(r.status)).map(reviewCopy);
      const studentsForExport = ssoBusinessPath
        ? new Map(rows.map(row => [row.ownerSubject,
          counselorScope?.students.get(row.ownerSubject) ?? { displayName: '认证学生', studentNo: '认证主体' }]))
        : roster.students;
      const file = await makeWorkbook(type, rows, studentsForExport, templateDirectory);
      const filename = encodeURIComponent((ssoBusinessPath ? '成果填报-' : '演示-') + achievementTypes[type].template);
      response.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename*=UTF-8''${filename}`
      });
      return response.end(file);
    }
    if (!isWrite || !(item || review)) fail(404, '接口不存在。');
    // Check ownership and edit state before parsing an uploaded file.
    if (item?.[1]) {
      const candidate = list().find(row => row.id === item[1]);
      if (!candidate || candidate.ownerSubject !== session.subject) fail(404, '找不到该记录。', 'NOT_FOUND');
      if (!['draft', 'returned'].includes(candidate.status)) fail(409, '已提交的成果不能修改。', 'STATUS_LOCKED');
    }
    const creating = method === 'POST' && path === '/api/records';
    const editing = method === 'PATCH' && item?.[1] && !item[2];
    const { body, file } = await readSubmission(request, creating || editing ? proofMaxMB : 0);
    if (Object.hasOwn(body, 'proof') || (Object.hasOwn(body, 'removeProof') && (!editing || typeof body.removeProof !== 'boolean'))) {
      fail(400, '证明材料操作无效。', 'INVALID_PROOF');
    }
    function confirmSession() {
      const current = ssoBusinessPath ? school.currentBusinessSession(request) : auth.identify(request).session;
      if (current?.csrfToken !== session.csrfToken || current.role !== session.role || current.subject !== session.subject) {
        fail(401, '登录身份已变化，请刷新后重试。', 'NO_SESSION');
      }
    }
    confirmSession();
    const persist = (patch, previous) => proofs.commit({
      previous, patch, file, removeProof: body.removeProof, requireProof
    }, change => {
      confirmSession();
      return previous ? store.update(previous.id, change, previous.version) : store.insert(change);
    });
    const at = new Date(now()).toISOString();
    const event = (action, note = '') => ({ action, note, actorSubject: session.subject, at });
    if (creating) {
      const fields = fieldsFor(body.type, body.fields);
      const submit = body.submit === true;
      if (submit) validSubmission(body.type, fields, requireTitle);
      const history = [event('created')];
      if (submit) history.push(event('submitted'));
      const record = await persist({ id: randomUUID(), version: 1, ownerSubject: session.subject, type: body.type,
        fields, status: submit ? 'submitted' : 'draft', createdAt: at, updatedAt: at, history });
      return json(response, 201, { record: view(record) });
    }
    const record = list().find(r => r.id === (item || review)[1]);
    if (!record || (isStudent ? record.ownerSubject !== session.subject : !assigned(record))) fail(404, '找不到该记录。', 'NOT_FOUND');
    checkVersion(record, body);
    const history = [...record.history];
    const changes = { updatedAt: at, history };
    if (item && ((item[2] && method === 'POST') || (!item[2] && method === 'PATCH'))) {
      if (!['draft', 'returned'].includes(record.status)) fail(409, '已提交的成果不能修改。', 'STATUS_LOCKED');
      if (!item[2]) {
        if (record.status === 'returned' && !record.lastReview) {
          changes.lastReview = { fields: record.fields, proof: record.proof ?? null, updatedAt: record.updatedAt, version: record.version, historyLength: record.history.length };
        }
        changes.fields = fieldsFor(record.type, body.fields);
        history.push(event('edited'));
      }
      if (item[2] || body.submit === true) {
        // Drafts and returns can predate the current school directory.
        changes.fields ??= fieldsFor(record.type, record.fields);
        validSubmission(record.type, changes.fields, requireTitle);
        changes.status = 'submitted';
        if (record.lastReview || changes.lastReview) changes.lastReview = null;
        history.push(event('submitted'));
      }
    } else if (review && method === 'POST') {
      const canCorrectApproval = record.status === 'approved' && body.action === 'return';
      if (record.status !== 'submitted' && !canCorrectApproval) fail(409, '该记录已处理。', 'STATUS_LOCKED');
      if (!['approve', 'return'].includes(body.action)) fail(400, '请选择通过或退回。');
      const note = body.note ?? '';
      if (typeof note !== 'string' || note.length > 2000) fail(400, '审核意见最多 2000 个字符。');
      if (body.action === 'return' && requireReturnNote && !note.trim()) fail(400, '退回时请说明需要补充的内容。', 'RETURN_NOTE_REQUIRED');
      changes.status = body.action === 'approve' ? 'approved' : 'returned';
      history.push(event(body.action, note.trim()));
    } else fail(405, '不支持该操作。');
    const updated = item ? await persist(changes, record) : await store.update(record.id, changes, record.version);
    return json(response, 200, { record: view(updated) });
  }
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'");
    handle(req, res).catch(error => {
      const status = error.status ?? 500;
      if (res.headersSent) return res.destroy();
      // Never leave a code or a state on a browser error page. API callers still get a precise status.
      if (school && req.method === 'GET' && req.url.split('?')[0] === '/api/auth/callback' &&
          /^\/(?:[A-Za-z0-9_-]+\/)*$/.test(cookiePath) && req.headers.accept?.includes('text/html') &&
          error.code !== 'ORIGIN_REJECTED') {
        const reason = status === 403 ? 'auth-denied' : status >= 500 ? 'auth-unavailable' : 'auth-error';
        res.writeHead(303, { Location: cookiePath + '#' + reason });
        return res.end();
      }
      json(res, status, { code: error.status ? error.code || 'REQUEST_ERROR' : 'SERVER_ERROR', message: error.status ? error.message : '服务处理失败，请稍后重试。' });
    });
  });
  return server;
}

if (import.meta.main) {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || (process.env.HOST && process.env.HOST !== '127.0.0.1')) throw new Error('服务仅允许监听本机有效端口。');
  const server = await createApp();
  server.listen(port, '127.0.0.1', () => console.log(`学生成果填报系统已启动 http://127.0.0.1:${port}/`));
}
