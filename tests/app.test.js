import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rmdir, stat, unlink } from 'node:fs/promises';
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { createApp } from '../server/index.js';
import { achievementTypes, cleanFields, fieldOptions, otherCompetitionType } from '../server/catalog.js';

const competitionFields = {
  competitionType: 'A级学科竞赛', competitionName: '中国国际大学生创新大赛（简称国创赛）',
  awardCategory: '国家级', awardLevel: '金奖'
};

function exportedSheet(buffer) {
  return strFromU8(unzipSync(buffer)['xl/worksheets/sheet1.xml']);
}

function exportedHeaders(buffer) {
  const files = unzipSync(buffer);
  const shared = strFromU8(files['xl/sharedStrings.xml']);
  const values = [...shared.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((item) =>
    [...item[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((part) => part[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')).join('')
  );
  const row = exportedSheet(buffer).match(/<row\b(?=[^>]*\br="1")[^>]*>([\s\S]*?)<\/row>/)?.[1] || '';
  return [...row.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)].map((cell) => values[Number(cell[2].match(/<v>(\d+)<\/v>/)?.[1])] ?? '');
}

function exportedCell(buffer, reference) {
  const sheet = exportedSheet(buffer);
  const escaped = reference.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const xml = sheet.match(new RegExp(`<c\\b(?=[^>]*\\br="${escaped}")[^>]*>([\\s\\S]*?)<\\/c>`))?.[1] || '';
  const value = xml.match(/<t\b[^>]*>([\s\S]*?)<\/t>/)?.[1] || '';
  return value.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
}

const trial = {
  mode: 'trial', publicOrigin: 'https://demo.invalid', secureCookie: true, cookiePath: '/student-achievements-test/',
  passwords: { student: randomUUID(), counselor: randomUUID() }
};

async function harness(t, appOptions = {}) {
  const directory = await mkdtemp(join(import.meta.dirname, '.demo-api-'));
  const dataPath = join(directory, 'records.json');
  t.after(async () => {
    await unlink(dataPath).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(directory);
  });
  const options = {
    mode: 'demo', dataPath, requireTitle: true, requireReturnNote: true, exportStatuses: ['approved'],
    cookiePath: '/', secureCookie: false, publicOrigin: '', ...appOptions
  };
  const server = await createApp(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  const proxy = options.mode === 'trial'
    ? { Host: new URL(options.publicOrigin).host, Origin: options.publicOrigin, 'X-Forwarded-Proto': 'https' }
    : {};

  // 只连接测试进程的回环地址。显式设置代理使用的 Host 头，保留 HTTPS 来源校验。
  async function api(path, { cookie, csrfToken, method = 'GET', body, headers = {} } = {}) {
    const requestHeaders = { ...proxy, ...headers };
    if (cookie) requestHeaders.Cookie = cookie;
    if (method !== 'GET') requestHeaders.Origin ??= base;
    if (csrfToken) requestHeaders['X-CSRF-Token'] = csrfToken;
    if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
    return new Promise((resolve, reject) => {
      const req = request(`${base}${path}`, { method, headers: requestHeaders }, (res) => {
        const data = [];
        res.on('data', (chunk) => data.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve(new Response(Buffer.concat(data), { status: res.statusCode, headers: res.headers })));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  const config = await (await api('/api/config')).json();
  async function login(account, password = config.passwordHint) {
    const response = await api('/api/demo/login', { method: 'POST', body: { account, password } });
    assert.equal(response.status, 200);
    const session = await response.json();
    assert.equal(session.account, account);
    const setCookie = response.headers.get('set-cookie');
    const cookie = setCookie.split(';')[0];
    return { session, cookie, csrfToken: session.csrfToken, setCookie };
  }
  return { api, base, login, config, dataPath };
}

async function expectError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).code, code);
}

test('demo sessions isolate student records and keep reviewer scope server-side', async (t) => {
  const { api, login } = await harness(t, { allowIsolationTestAccount: true });
  const student = await login('student-demo');
  assert.equal(student.session.demo, true);
  assert.match(student.session.warning, /不是学校统一认证账号/);
  const own = await api('/api/records', student);
  assert.equal(own.status, 200);
  const ownRecords = (await own.json()).records;
  assert.equal(ownRecords.length, 2);
  assert.ok(ownRecords.every((record) => record.ownerSubject === 'demo-student-001'));

  const spoofed = await api('/api/records', {
    ...student, method: 'POST',
    body: { type: 'paper', ownerSubject: 'someone-else', status: 'approved', fields: { paperName: '本地测试论文' } }
  });
  assert.equal(spoofed.status, 201);
  const created = (await spoofed.json()).record;
  assert.equal(created.ownerSubject, 'demo-student-001');
  assert.equal(created.status, 'draft');

  const otherStudent = await login('student-isolation-test');
  const otherRecordsResponse = await api('/api/records', otherStudent);
  const otherRecords = (await otherRecordsResponse.json()).records;
  assert.deepEqual(otherRecords.map((record) => record.id), ['DEMO-REC-003']);
  const crossStudentEdit = await api('/api/records/DEMO-REC-001', {
    ...otherStudent, method: 'PATCH', body: { version: 1, fields: { paperName: '不得覆盖他人记录' } }
  });
  assert.equal(crossStudentEdit.status, 404);

  const reviewer = await login('counselor-demo');
  assert.equal((await api('/api/records', reviewer)).status, 403);
  const queue = await api('/api/reviews', reviewer);
  assert.equal(queue.status, 200);
  assert.deepEqual((await queue.json()).records.map((record) => record.id), ['DEMO-REC-001']);
});

test('all four achievement types accept their own field sets', async (t) => {
  const { api, login } = await harness(t);
  const student = await login('student-demo');
  for (const [type, definition] of Object.entries(achievementTypes)) {
    const fields = Object.fromEntries(definition.fields.map(([key]) => [key, `演示填写：${key}`]));
    Object.assign(fields, {
      competition: competitionFields,
      sports: { eventCategory: '国家级', awardLevel: '一等奖' },
      paper: { indexing: 'SCI' },
      patent: { category: '软件著作权' }
    }[type]);
    const response = await api('/api/records', { ...student, method: 'POST', body: { type, fields } });
    assert.equal(response.status, 201);
    const { record } = await response.json();
    assert.equal(record.type, type);
    assert.equal(record.ownerSubject, 'demo-student-001');
    assert.deepEqual(Object.keys(record.fields), definition.fields.map(([key]) => key));
  }
});

test('students receive the exact school lists, including the separate high-level group', async t => {
  const { api, login, config } = await harness(t);
  const path = '/api/records?include=fieldOptions';
  assert.equal(config.fieldOptions, undefined);
  assert.equal((await api(path)).status, 401);
  assert.equal((await api(path, await login('counselor-demo'))).status, 403);
  const student = await login('student-demo');
  const { fieldOptions: options } = await (await api(path, student)).json();
  assert.deepEqual(options, fieldOptions);
  assert.equal((await (await api('/api/records', student)).json()).fieldOptions, undefined);
  const groups = Object.entries(options.competitions);
  assert.deepEqual(groups.map(([name, names]) => [name, names.length]), [
    ['A级学科竞赛', 4], ['B级学科竞赛', 76], ['高水平学科竞赛', 12], ['C级学科竞赛', 353]
  ]);
  assert.equal(new Set(groups.flatMap(([, names]) => names)).size, 445);
  for (const [competitionType, names] of groups) {
    for (const competitionName of names) {
      assert.equal(cleanFields('competition', { competitionType, competitionName }).competitionName, competitionName);
    }
  }
  assert.deepEqual(options.competition.awardCategory, ['国家级', '省部级']);
  assert.deepEqual(options.competition.awardLevel, ['金奖', '银奖', '铜奖', '一等奖', '二等奖', '三等奖', '特等奖']);
  assert.deepEqual(options.sports.eventCategory, options.competition.awardCategory);
  assert.deepEqual(options.sports.awardLevel, options.competition.awardLevel);
  assert.deepEqual(options.paper.indexing, ['CPCI', 'CSCD', 'CSSCI', 'EI', 'SCI', 'SSCI', '北大中文核心期刊', '其他期刊']);
  assert.deepEqual(options.patent.category, ['发明专利', '实用新型专利', '外观设计专利', '软件著作权']);
});

test('competition and sports restriction fields accept only exact selections in drafts and submissions', async t => {
  const { api, login } = await harness(t);
  const student = await login('student-demo');
  const create = (type, fields, submit = true) => api('/api/records', { ...student, method: 'POST', body: { type, fields, submit } });
  for (const invalid of [
    { competitionType: '' }, { competitionType: 'B级学科竞赛' },
    { competitionType: 'constructor' }, { competitionName: '国创' }, { awardCategory: '校级' }, { awardLevel: '优秀奖' }
  ]) {
    for (const submit of [false, true]) {
      await expectError(await create('competition', { ...competitionFields, ...invalid }, submit), 400, 'INVALID_RECORD');
    }
  }
  const otherFields = { ...competitionFields, competitionType: otherCompetitionType, competitionName: '虚构校级科技竞赛' };
  assert.equal(cleanFields('competition', otherFields).competitionName, otherFields.competitionName);
  const otherResponse = await create('competition', otherFields);
  assert.equal(otherResponse.status, 201);
  const otherRecord = (await otherResponse.json()).record;
  const reviewer = await login('counselor-demo');
  const otherDecision = await api('/api/reviews/' + otherRecord.id, {
    ...reviewer, method: 'POST', body: { version: otherRecord.version, action: 'approve' }
  });
  assert.equal(otherDecision.status, 200);
  const otherWorkbook = Buffer.from(await (await api('/api/export/competition', reviewer)).arrayBuffer());
  assert.equal(exportedCell(otherWorkbook, 'C2'), otherFields.competitionName);
  assert.equal(exportedCell(otherWorkbook, 'G2'), otherCompetitionType);
  await expectError(await create('paper', { paperName: '虚构论文', indexing: 'sci' }), 400, 'INVALID_RECORD');
  await expectError(await create('patent', { name: '虚构专利', category: '其他' }), 400, 'INVALID_RECORD');
  const createSports = (fields, submit = true) => create('sports', { eventName: '虚构体育艺术比赛', ...fields }, submit);
  for (const invalid of [
    { eventCategory: '校级', awardLevel: '金奖' },
    { eventCategory: '国家级', awardLevel: '优秀奖' }
  ]) {
    for (const submit of [false, true]) {
      await expectError(await createSports(invalid, submit), 400, 'INVALID_RECORD');
    }
  }
  const validSports = await createSports({ eventCategory: '省部级', awardLevel: '二等奖' });
  assert.equal(validSports.status, 201);
  assert.deepEqual((await validSports.json()).record.fields, {
    eventName: '虚构体育艺术比赛', eventCategory: '省部级', awardLevel: '二等奖',
    awardTime: '', organizer: '', studentRank: '', notes: ''
  });
  const saved = await create('competition', { competitionType: 'A级学科竞赛' }, false);
  assert.equal(saved.status, 201);
  const { record } = await saved.json();
  const path = '/api/records/' + record.id;
  await expectError(await api(path + '/submit', { ...student, method: 'POST', body: { version: 1 } }), 400, 'TITLE_REQUIRED');
  const edit = fields => api(path, { ...student, method: 'PATCH', body: { fields, version: 1, submit: true } });
  await expectError(await edit({ ...competitionFields, competitionType: 'C级学科竞赛' }), 400, 'INVALID_RECORD');
  const submitted = (await (await edit(competitionFields)).json()).record;
  assert.equal(submitted.status, 'submitted');
  assert.equal((await api('/api/reviews/' + record.id, {
    ...reviewer, method: 'POST', body: { version: submitted.version, action: 'approve' }
  })).status, 200);
  const workbook = Buffer.from(await (await api('/api/export/competition', reviewer)).arrayBuffer());
  const normalRow = Array.from({ length: 10 }, (_, index) => {
    const row = index + 2;
    return Object.fromEntries(Object.entries({ C: 'competitionName', E: 'awardCategory', F: 'awardLevel', G: 'competitionType' })
      .map(([column, field]) => [field, exportedCell(workbook, `${column}${row}`)]));
  }).find(row => row.competitionName === competitionFields.competitionName);
  assert.deepEqual(normalRow, competitionFields);
});

test('review decisions transition records and export the original workbook columns', async (t) => {
  const { api, login } = await harness(t);
  const reviewer = await login('counselor-demo');
  const decision = await api('/api/reviews/DEMO-REC-001', {
    ...reviewer, method: 'POST', body: { version: 1, action: 'approve', note: '演示审核通过' }
  });
  assert.equal(decision.status, 200);
  assert.equal((await decision.json()).record.status, 'approved');

  const exported = await api('/api/export/competition', reviewer);
  assert.equal(exported.status, 200);
  const workbook = Buffer.from(await exported.arrayBuffer());
  assert.deepEqual(exportedHeaders(workbook), ['学号', '学生姓名', '竞赛名称', '获奖时间', '获奖类别', '获奖等级', '竞赛类型', '说明', '填报人']);
  assert.equal(exportedCell(workbook, 'A2'), 'DEMO-S-001');
  assert.equal(exportedCell(workbook, 'C2'), '演示用：校园创新设计竞赛');

  const expectedHeaders = {
    sports: ['学号', '学生姓名', '比赛名称', '赛事类别', '获奖等级', '获奖时间', '主办单位', '学生排名', '说明', '填报人'],
    paper: ['学号', '学生姓名', '论文名称', '发表期刊', '发表时间', '收录情况', '填报人'],
    patent: ['学号', '学生姓名', '名称', '类别', '授权号', '获批时间', '是否第一发明人', '填报人']
  };
  for (const [type, headers] of Object.entries(expectedHeaders)) {
    const response = await api(`/api/export/${type}`, reviewer);
    assert.equal(response.status, 200);
    const archive = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(exportedHeaders(archive), headers);
  }

  const denied = await api('/api/export/paper', await login('student-demo'));
  assert.equal(denied.status, 403);
});

test('export statuses stay configurable for the local demo', async (t) => {
  const { api, login } = await harness(t, { exportStatuses: ['submitted'] });
  const reviewer = await login('counselor-demo');
  const response = await api('/api/export/competition', reviewer);
  assert.equal(response.status, 200);
  assert.equal(exportedCell(Buffer.from(await response.arrayBuffer()), 'C2'), '演示用：校园创新设计竞赛');
});


test('sso mode disables demo login and does not open demo storage', async (t) => {
  const { api, config, dataPath } = await harness(t, { mode: 'sso' });
  assert.equal(config.mode, 'sso');
  assert.equal(Object.hasOwn(config, 'passwordHint'), false);
  await expectError(await api('/api/demo/login', { method: 'POST', body: { account: 'student-demo' } }), 503, 'DEMO_LOGIN_DISABLED');
  for (const endpoint of ['/api/auth/login', '/api/auth/callback']) {
    await expectError(await api(endpoint), 503, 'SSO_NOT_CONFIGURED');
  }
  const health = await api('/api/health');
  assert.deepEqual(await health.json(), { ok: true, service: 'student-achievement-reporting', mode: 'sso', demoData: false });
  await assert.rejects(stat(dataPath), { code: 'ENOENT' });
});

test('normal startup exposes exactly two radio accounts and only local config contains the hint', async (t) => {
  const { api, config } = await harness(t);
  const page = await api('/');
  assert.equal(page.status, 200);
  const html = await page.text();
  const accounts = [...html.matchAll(/<input\b(?=[^>]*\bname="account")(?=[^>]*\btype="radio")[^>]*\bvalue="([^"]+)"[^>]*>/g)];
  assert.deepEqual(accounts.map(match => match[1]).sort(), ['counselor-demo', 'student-demo']);
  assert.equal(config.mode, 'demo');
  assert.ok(config.passwordHint);
  assert.ok(!html.includes(config.passwordHint));
  assert.ok(!(await (await api('/app.js')).text()).includes(config.passwordHint));
  const styles = await (await api('/styles.css')).text();
  assert.match(styles, /\.login-button\s*\{[^}]*display:\s*flex/);
  assert.match(styles, /\.login-button\s*\{[^}]*text-decoration:\s*none/);
});

test('account maps to role on the server, and a role alone never logs in', async (t) => {
  const { api, config } = await harness(t);
  const password = config.passwordHint;
  for (const body of [{ role: 'counselor', password }, { account: 'student-isolation-test', password },
    { account: 'student-demo', password: 'wrong' }, { account: 'student-demo', password: [password] }]) {
    await expectError(await api('/api/demo/login', { method: 'POST', body }), 401, 'INVALID_DEMO_CREDENTIALS');
  }
  const response = await api('/api/demo/login', { method: 'POST', body: { account: 'student-demo', role: 'counselor', password } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).role, 'student');
});

test('trial requires HTTPS and distinct passwords, with no demo hint or isolation account', async (t) => {
  for (const invalid of [{ secureCookie: false }, { cookiePath: '/' }, { publicOrigin: '' },
    { passwords: { student: trial.passwords.student, counselor: trial.passwords.student } }]) {
    await assert.rejects(harness(t, { ...trial, ...invalid }), /远程测试|口令/);
  }
  const { api, login, config } = await harness(t, { ...trial, allowIsolationTestAccount: true });
  assert.equal(Object.hasOwn(config, 'passwordHint'), false);
  const page = await (await api('/')).text();
  for (const password of Object.values(trial.passwords)) {
    assert.ok(!JSON.stringify(config).includes(password));
    assert.ok(!page.includes(password));
  }
  const submit = (body, headers) => api('/api/demo/login', { method: 'POST', body, headers });
  const studentLogin = { account: 'student-demo', password: trial.passwords.student };
  for (const headers of [{ Origin: 'https://other.invalid' }, { 'X-Forwarded-Proto': 'http' }, { Host: 'other.invalid' }]) {
    await expectError(await submit(studentLogin, headers), 403, 'ORIGIN_REJECTED');
  }
  for (const body of [{ ...studentLogin, password: trial.passwords.counselor }, { ...studentLogin, account: 'counselor-demo' },
    { ...studentLogin, account: 'student-isolation-test' }, { ...studentLogin, password: 'demo1234' }]) {
    await expectError(await submit(body), 401, 'INVALID_DEMO_CREDENTIALS');
  }
  const student = await login('student-demo', trial.passwords.student);
  const counselor = await login('counselor-demo', trial.passwords.counselor);
  assert.equal(student.session.role, 'student');
  assert.equal(counselor.session.role, 'counselor');
  for (const { setCookie } of [student, counselor]) {
    assert.ok(setCookie.includes(`Path=${trial.cookiePath};`));
    assert.match(setCookie, /; Secure\b/);
    assert.match(setCookie, /; HttpOnly\b/);
  }
  const post = { ...student, method: 'POST', body: { type: 'paper', fields: { paperName: '代理来源演示论文' } } };
  await expectError(await api('/api/records', { ...post, headers: { Origin: 'https://other.invalid' } }), 403, 'REQUEST_REJECTED');
  assert.equal((await api('/api/records', post)).status, 201);
});

test('local demo rejects forged HTTPS origins and missing or unrelated CSRF tokens', async (t) => {
  const { api, base, login, config } = await harness(t);
  const headers = { 'X-Forwarded-Proto': 'https', Origin: base.replace('http:', 'https:') };
  const body = { account: 'student-demo', password: config.passwordHint };
  await expectError(await api('/api/demo/login', { method: 'POST', headers, body }), 403, 'ORIGIN_REJECTED');
  const student = await login('student-demo');
  const counselor = await login('counselor-demo');
  const post = { ...student, method: 'POST', body: { type: 'paper', fields: {} } };
  for (const invalid of [{ headers }, { csrfToken: undefined }, { csrfToken: counselor.csrfToken }]) {
    await expectError(await api('/api/records', { ...post, ...invalid }), 403, 'REQUEST_REJECTED');
  }
});

test('logout and one-hour session expiry are enforced by the server', async (t) => {
  let clock = Date.now();
  const { api, login } = await harness(t, { now: () => clock });
  const student = await login('student-demo');
  const counselor = await login('counselor-demo');
  const logout = await api('/api/logout', { ...student, method: 'POST', body: {} });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0\b/);
  await expectError(await api('/api/records', student), 401, 'NO_SESSION');
  clock += 3_599_999;
  assert.equal((await api('/api/session', counselor)).status, 200);
  clock += 1;
  await expectError(await api('/api/session', counselor), 401, 'NO_SESSION');
  await expectError(await api('/api/reviews', counselor), 401, 'NO_SESSION');
});

test('students own their drafts and assigned counselors cannot see drafts or unassigned submissions', async (t) => {
  const { api, login } = await harness(t, { allowIsolationTestAccount: true, exportStatuses: ['submitted'] });
  const student = await login('student-demo');
  const other = await login('student-isolation-test');
  const counselor = await login('counselor-demo');
  const created = await api('/api/records', { ...student, method: 'POST', body: { type: 'paper', fields: {} } });
  assert.equal(created.status, 201);
  const { record } = await created.json();
  assert.equal(record.version, 1);
  assert.equal(record.status, 'draft');
  const path = `/api/records/${record.id}`;
  const submit = { ...student, method: 'POST', body: { version: record.version } };
  await expectError(await api(`${path}/submit`, submit), 400, 'TITLE_REQUIRED');
  await expectError(await api(`${path}/submit`, { ...submit, ...other }), 404, 'NOT_FOUND');
  await expectError(await api('/api/reviews?scope=all', student), 403, 'ROLE_REQUIRED');
  await expectError(await api('/api/reviews/DEMO-REC-001', { ...student, method: 'POST', body: { action: 'approve', version: 1 } }), 403, 'ROLE_REQUIRED');
  await expectError(await api('/api/records', { ...counselor, method: 'POST', body: { type: 'paper', fields: {} } }), 403, 'ROLE_REQUIRED');
  const reviewed = await (await api('/api/reviews?scope=all', counselor)).json();
  assert.deepEqual(reviewed.records.map(row => row.id).sort(), ['DEMO-REC-001', 'DEMO-REC-002']);
  assert.deepEqual(Object.keys(reviewed.students), ['demo-student-001']);
  for (const id of [record.id, 'DEMO-REC-003']) {
    const decision = await api(`/api/reviews/${id}`, { ...counselor, method: 'POST', body: { version: 1, action: 'approve' } });
    await expectError(decision, 404, 'NOT_FOUND');
  }
  const sports = await api('/api/export/sports', counselor);
  assert.equal(sports.status, 200);
  assert.doesNotMatch(exportedSheet(Buffer.from(await sports.arrayBuffer())), /<row\b[^>]*r="2"/);
  const patch = await api(path, { ...student, method: 'PATCH', body: { version: 1, fields: { paperName: '演示论文' } } });
  assert.equal(patch.status, 200);
  const draft = (await patch.json()).record;
  assert.equal(draft.version, 2);
  assert.equal(draft.status, 'draft');
  await expectError(await api(`${path}/submit`, submit), 409, 'VERSION_CONFLICT');
  const sent = await api(`${path}/submit`, { ...submit, body: { version: draft.version } });
  assert.equal(sent.status, 200);
  const submitted = (await sent.json()).record;
  assert.equal(submitted.version, 3);
  assert.equal(submitted.status, 'submitted');
  assert.deepEqual(submitted.history.map(e => e.action), ['created', 'edited', 'submitted']);
  assert.ok((await (await api('/api/reviews', counselor)).json()).records.some(row => row.id === record.id));
});

test('returned records accept corrections and resubmission under the same ID', async (t) => {
  const { api, login } = await harness(t);
  const student = await login('student-demo');
  const counselor = await login('counselor-demo');
  const reviewPath = '/api/reviews/DEMO-REC-001';
  const path = '/api/records/DEMO-REC-001';
  const note = '请补充获奖说明';
  const sendBack = (text) => api(reviewPath, { ...counselor, method: 'POST', body: { version: 1, action: 'return', note: text } });
  await expectError(await sendBack('   '), 400, 'RETURN_NOTE_REQUIRED');
  const returned = (await (await sendBack(note)).json()).record;
  assert.equal(returned.status, 'returned');
  assert.equal(returned.version, 2);
  const mine = (await (await api('/api/records', student)).json()).records.find(row => row.id === returned.id);
  assert.equal(mine.history.at(-1).note, note);
  // Legacy free-text records remain reviewable, but must match the new list on resubmission.
  await expectError(await api(`${path}/submit`, { ...student, method: 'POST', body: { version: mine.version } }), 400, 'INVALID_RECORD');
  const fields = { ...mine.fields, ...competitionFields, notes: '补充说明，仅演示' };
  const edit = await api(path, { ...student, method: 'PATCH', body: { version: mine.version, fields } });
  assert.equal(edit.status, 200);
  const corrected = (await edit.json()).record;
  assert.equal(corrected.status, 'returned');
  const response = await api(`${path}/submit`, { ...student, method: 'POST', body: { version: corrected.version } });
  const submitted = (await response.json()).record;
  assert.equal(submitted.status, 'submitted');
  assert.equal(submitted.id, returned.id);
  const queue = await (await api('/api/reviews', counselor)).json();
  assert.equal(queue.records.find(row => row.id === submitted.id).fields.notes, fields.notes);
  const approval = await api(reviewPath, { ...counselor, method: 'POST', body: { version: submitted.version, action: 'approve' } });
  const approved = (await approval.json()).record;
  assert.equal(approved.status, 'approved');
  assert.deepEqual(approved.history.slice(-4).map(e => e.action), ['return', 'edited', 'submitted', 'approve']);
  await expectError(await api(path, { ...student, method: 'PATCH', body: { version: approved.version, fields } }), 409, 'STATUS_LOCKED');
  const correction = await api(reviewPath, { ...counselor, method: 'POST', body: {
    version: approved.version, action: 'return', note: '误操作通过，退回补充后重新确认'
  } });
  assert.equal(correction.status, 200);
  const correctedApproval = (await correction.json()).record;
  assert.equal(correctedApproval.status, 'returned');
  assert.equal(correctedApproval.version, approved.version + 1);
  assert.equal(correctedApproval.history.at(-1).action, 'return');
  const editable = (await (await api('/api/records', student)).json()).records.find(row => row.id === approved.id);
  const resubmitted = await api(`${path}/submit`, { ...student, method: 'POST', body: { version: editable.version } });
  assert.equal(resubmitted.status, 200);
  assert.equal((await resubmitted.json()).record.status, 'submitted');
});

test('one-step submission validates first, then saves the new or edited record atomically', async (t) => {
  const { api, login } = await harness(t);
  const student = await login('student-demo');
  const counselor = await login('counselor-demo');
  const create = (fields, submit) => api('/api/records', { ...student, method: 'POST', body: { type: 'patent', fields, submit } });
  await expectError(await create({ name: '  ' }, true), 400, 'TITLE_REQUIRED');
  const fields = { name: '虚构演示授权' };
  const first = (await (await create(fields, true)).json()).record;
  assert.equal(first.version, 1);
  assert.equal(first.status, 'submitted');
  assert.deepEqual(first.history.map(e => e.action), ['created', 'submitted']);
  const draft = (await (await create({}, false)).json()).record;
  const change = (input) => api(`/api/records/${draft.id}`, {
    ...student, method: 'PATCH', body: { version: draft.version, fields: input, submit: true }
  });
  await expectError(await change({ category: '发明专利' }), 400, 'TITLE_REQUIRED');
  const edited = (await (await change(fields)).json()).record;
  assert.equal(edited.id, draft.id);
  assert.equal(edited.status, 'submitted');
  assert.equal(edited.version, 2);
  assert.deepEqual(edited.history.map(e => e.action), ['created', 'edited', 'submitted']);
  for (const [route, actor] of [['/api/records', student], ['/api/reviews', counselor]]) {
    const records = (await (await api(route, actor)).json()).records.filter(r => r.type === 'patent');
    assert.deepEqual(records.map(r => r.id).sort(), [first.id, draft.id].sort());
  }
});

test('simultaneous reviews cannot overwrite an earlier decision', async (t) => {
  const { api, login } = await harness(t);
  const counselor = await login('counselor-demo');
  const decide = (action) => api('/api/reviews/DEMO-REC-001', {
    ...counselor, method: 'POST', body: { version: 1, action, note: '演示审核意见' }
  });
  const results = await Promise.all([decide('approve'), decide('return')]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  await expectError(results.find(r => r.status === 409), 409, 'VERSION_CONFLICT');
  const committed = (await results.find(r => r.status === 200).json()).record;
  assert.equal(committed.version, 2);
  assert.equal(committed.history.length, 2);
  const all = await (await api('/api/reviews?scope=all', counselor)).json();
  assert.deepEqual(all.records.find(row => row.id === committed.id), committed);
});

test('a returned draft stays private until the student resubmits', async t => {
  const { api, login } = await harness(t, { exportStatuses: ['returned'] });
  const counselor = await login('counselor-demo');
  const student = await login('student-demo');
  const path = '/api/records/DEMO-REC-001';
  const returned = (await (await api('/api/reviews/DEMO-REC-001', {
    ...counselor, method: 'POST', body: { version: 1, action: 'return', note: '演示退回' }
  })).json()).record;
  const fields = { ...competitionFields, notes: '演示修改尚未补交' };
  const saved = (await (await api(path, { ...student, method: 'PATCH', body: { fields, version: returned.version } })).json()).record;
  const seen = async () => (await (await api('/api/reviews?scope=all', counselor)).json()).records.find(row => row.id === saved.id);
  assert.equal(saved.fields.competitionName, fields.competitionName);
  assert.deepEqual(await seen(), returned);
  const report = await api('/api/export/competition', counselor);
  assert.equal(exportedCell(Buffer.from(await report.arrayBuffer()), 'C2'), returned.fields.competitionName);
  const resubmit = await api(`${path}/submit`, { ...student, method: 'POST', body: { version: saved.version } });
  assert.equal(resubmit.status, 200);
  assert.equal((await seen()).fields.competitionName, fields.competitionName);
  assert.equal((await (await api('/api/config', student)).json()).session.role, 'student');
});
