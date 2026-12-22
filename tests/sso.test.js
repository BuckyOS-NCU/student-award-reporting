import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp } from '../server/index.js';

// 所有人员和授权值都是离线测试样例。只把网关地址作为字符串比较，不跟随重定向。
const origin = 'https://demo.invalid';
const cookiePath = '/student-award-reporting/';
const gateway = 'https://iaa.ncu.edu.cn/openapi/v1/auth/sso/';
const ssoEnv = {
  ACHIEVEMENTS_IAADP_APPROVED: 'true',
  ACHIEVEMENTS_IAADP_APP_KEY: 'demo-client-offline',
  ACHIEVEMENTS_IAADP_APP_SECRET: randomUUID(),
  ACHIEVEMENTS_IAADP_CALLBACK_URL: `${origin}${cookiePath}api/auth/callback`,
  ACHIEVEMENTS_IAADP_MODE: 'cas'
};
const profiles = {
  student: { userId: 'DEMO001234', realName: '虚构测试学生', roleId: 'STUDENT', userType: 'UNDERGRADUATE', currentStatus: '在读' },
  employee: { userId: 'DEMO005678', realName: '虚构测试教师', roleId: 'TEACHER', userType: 'TEACHER', currentStatus: '在职' },
  superadmin: { userId: 'DEMOAdmin234', realName: '虚构测试管理员', roleId: 'OTHER', userType: 'OTHER', currentStatus: '其他' }
};
const adminEnv = { ...ssoEnv, ACHIEVEMENTS_SUPER_ADMIN_USER_ID: profiles.superadmin.userId };
const managementPath = '/api/session?view=management';
const code = 'oac_offline_democode';
const ticket = 'offline-ticket-private';
const success = (data) => Response.json({ code: '200', data: { expiresIn: 90, authTicket: ticket, ...data } });

test.beforeEach(t => {
  // 请求经本机 HTTP 发送。即便代码漏用了注入的模拟网关，也不允许向校方发起 fetch。
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止真实网络请求'); });
  t.after(() => assert.equal(network.mock.callCount(), 0));
});

async function harness(t, { env = ssoEnv, reply = () => success(profiles.student), mode = 'sso', dataPath = import.meta.dirname,
  relationFetch = globalThis.fetch } = {}) {
  let epoch = Date.UTC(2026, 11, 21, 9);
  const calls = [];
  const server = await createApp({
    mode, publicOrigin: origin, cookiePath, secureCookie: true, ssoEnv: env,
    dataPath, now: () => epoch,
    relationFetch,
    exchangeFetch: async (url, options) => {
      calls.push({ url: String(url), options });
      return reply();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  function api(path, cookie, { method = 'GET', csrfToken, accept, body } = {}) {
    const headers = { Host: 'demo.invalid', 'X-Forwarded-Proto': 'https' };
    if (cookie) headers.Cookie = cookie;
    if (accept) headers.Accept = accept;
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    if (method !== 'GET') {
      headers.Origin = origin;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
    }
    return new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path, headers, method }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', part => { text += part; });
        res.on('error', reject);
        res.on('end', () => resolve({
          status: res.statusCode, headers: res.headers, cookies: res.headers['set-cookie'] ?? [], text
        }));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  async function begin() {
    const start = await api('/api/auth/login');
    assert.equal(start.status, 303);
    const target = new URL(start.headers.location);
    assert.equal(target.origin + target.pathname, `${gateway}authorize`);
    assert.equal(target.searchParams.get('clientId'), ssoEnv.ACHIEVEMENTS_IAADP_APP_KEY);
    assert.equal(target.searchParams.get('redirectUri'), ssoEnv.ACHIEVEMENTS_IAADP_CALLBACK_URL);
    assert.equal(target.searchParams.get('mode'), 'cas');
    assert.ok(!start.headers.location.includes(ssoEnv.ACHIEVEMENTS_IAADP_APP_SECRET));
    const state = target.searchParams.get('state');
    assert.match(state, /^[A-Za-z0-9_-]{43}$/);
    const cookie = secureCookie(start, 'achievement_flow');
    return { cookie, state, path: `/api/auth/callback?${new URLSearchParams({ code, state })}` };
  }
  return { api, begin, calls, advance(ms) { epoch += ms; } };
}

test('统一认证学生可填写成果，提交记录按认证主体隔离，超级管理员可审核全量记录', async t => {
  const directory = await mkdtemp(join(import.meta.dirname, '.sso-trial-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let current = profiles.student;
  const { api, begin } = await harness(t, { mode: 'sso-trial', dataPath: join(directory, 'records.json'), env: adminEnv, reply: () => success(current) });
  const config = JSON.parse((await api('/api/config')).text);
  assert.equal(config.mode, 'sso-trial');
  assert.equal(config.demoData, undefined);
  assert.equal(config.ssoReady, true);
  assert.equal(JSON.parse((await api('/api/health')).text).demoData, false);
  const first = await begin();
  const firstResponse = await api(first.path, first.cookie);
  const firstCookie = secureCookie(firstResponse, 'achievement_sso');
  const firstSession = JSON.parse((await api('/api/session', firstCookie)).text);
  assert.equal(firstSession.identity, 'student');
  assert.equal(firstSession.demo, false);
  assert.equal(firstSession.displayName, profiles.student.realName);
  assert.equal(firstSession.roleLabel, '学生');
  assert.equal(firstSession.businessTest, true);
  assert.equal(firstSession.subject, undefined);
  const options = JSON.parse((await api('/api/records?include=fieldOptions', firstCookie)).text).fieldOptions;
  assert.equal(options.competitions['A级学科竞赛'].length, 4);
  const mismatch = await api('/api/records', firstCookie, { method: 'POST', csrfToken: firstSession.csrfToken,
    body: { type: 'competition', fields: { competitionType: 'A级学科竞赛', competitionName: '全国大学生数学建模竞赛' }, submit: true } });
  assert.equal(mismatch.status, 400);
  assert.equal(JSON.parse(mismatch.text).code, 'INVALID_RECORD');
  assert.equal(firstSession.studentNo, '学号 ****234');
  assert.equal((await api('/api/demo/login', firstCookie, { method: 'POST' })).status, 503);
  const created = await api('/api/records', firstCookie, { method: 'POST', csrfToken: firstSession.csrfToken,
    body: { type: 'paper', fields: { paperName: '测试填报论文', journal: '测试刊物' }, submit: true } });
  assert.equal(created.status, 201);
  const firstRecords = JSON.parse((await api('/api/records', firstCookie)).text).records;
  assert.equal(firstRecords.length, 1);
  assert.equal(firstRecords[0].status, 'submitted');

  current = { ...profiles.student, userId: 'DEMO001299', realName: '另一虚构学生' };
  const second = await begin();
  const secondCookie = secureCookie(await api(second.path, second.cookie), 'achievement_sso');
  const secondSession = JSON.parse((await api('/api/session', secondCookie)).text);
  assert.equal(secondSession.subject, undefined);
  const secondRecords = JSON.parse((await api('/api/records', secondCookie)).text).records;
  assert.equal(secondRecords.length, 0);
  assert.equal((await api(`/api/records/${firstRecords[0].id}`, secondCookie, { method: 'PATCH', csrfToken: secondSession.csrfToken,
    body: { version: firstRecords[0].version, fields: { paperName: '不得修改另一账号' } } })).status, 404);
  assert.equal((await api('/api/reviews', firstCookie)).status, 403);
  assert.equal((await api('/api/export/paper', firstCookie)).status, 403);

  current = profiles.superadmin;
  const admin = await begin();
  const adminCookie = secureCookie(await api(admin.path, admin.cookie), 'achievement_sso');
  const adminSession = JSON.parse((await api('/api/session', adminCookie)).text);
  assert.equal(adminSession.role, 'counselor');
  const queue = await api('/api/reviews?scope=all', adminCookie);
  assert.equal(queue.status, 200);
  const queueBody = JSON.parse(queue.text);
  assert.equal(queueBody.records.length, 1);
  const decision = await api(`/api/reviews/${firstRecords[0].id}`, adminCookie, { method: 'POST', csrfToken: adminSession.csrfToken,
    body: { version: firstRecords[0].version, action: 'approve', note: '测试审核通过' } });
  assert.equal(decision.status, 200);
  assert.equal(JSON.parse(decision.text).record.status, 'approved');
  assert.equal((await api('/api/export/paper', adminCookie)).status, 200);
});

test('统一认证教职工不能进入业务，超级管理员仅以测试审核角色进入全量队列', async t => {
  const directory = await mkdtemp(join(import.meta.dirname, '.sso-trial-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const employeeHarness = await harness(t, { mode: 'sso-trial', dataPath: join(directory, 'employee.json'),
    env: adminEnv, reply: () => success(profiles.employee) });
  const employeeFlow = await employeeHarness.begin();
  const employeeCookie = secureCookie(await employeeHarness.api(employeeFlow.path, employeeFlow.cookie), 'achievement_sso');
  assert.equal((await employeeHarness.api('/api/records', employeeCookie)).status, 403);
  assert.equal((await employeeHarness.api('/api/reviews', employeeCookie)).status, 403);
  assert.equal((await employeeHarness.api('/api/export/paper', employeeCookie)).status, 403);
  assert.equal(JSON.parse((await employeeHarness.api('/api/session', employeeCookie)).text).role, undefined);

  const adminHarness = await harness(t, { mode: 'sso-trial', dataPath: join(directory, 'admin.json'),
    env: adminEnv, reply: () => success(profiles.superadmin) });
  const adminFlow = await adminHarness.begin();
  const adminCookie = secureCookie(await adminHarness.api(adminFlow.path, adminFlow.cookie), 'achievement_sso');
  const adminSession = JSON.parse((await adminHarness.api('/api/session', adminCookie)).text);
  assert.equal(adminSession.role, 'counselor');
  assert.equal((await adminHarness.api('/api/records', adminCookie)).status, 403);
  assert.equal((await adminHarness.api('/api/reviews?scope=all', adminCookie)).status, 200);
  assert.equal((await adminHarness.api('/api/export/paper', adminCookie)).status, 200);
});

test('正式辅导员只看到关系接口返回的学生，签名和查询范围正确', async t => {
  const directory = await mkdtemp(join(import.meta.dirname, '.sso-relation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const relationSecret = 'offline-relation-secret';
  const relationEnv = {
    ...adminEnv,
    ACHIEVEMENTS_COUNSELOR_RELATION_ENABLED: 'true',
    IAADP_OPEN_API_BASE_URL: 'https://iaa.test.invalid',
    IAADP_OPEN_APP_KEY: 'jwc_smart_app',
    IAADP_OPEN_APP_SECRET: relationSecret
  };
  let current = profiles.student;
  const relationCalls = [];
  const relationFetch = async (url, options) => {
    relationCalls.push({ url: String(url), options });
    const parsed = new URL(url);
    const headers = new Headers(options.headers);
    const values = {
      'X-Open-AppKey': headers.get('X-Open-AppKey'),
      'X-Open-Nonce': headers.get('X-Open-Nonce'),
      'X-Open-Timestamp': headers.get('X-Open-Timestamp'),
      counselorId: parsed.searchParams.get('counselorId'),
      page: parsed.searchParams.get('page'),
      size: parsed.searchParams.get('size')
    };
    const canonical = Object.entries(values).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, value]) => `${key}=${value}`).join('&') + `&app_secret=${relationSecret}`;
    const expected = createHmac('sha256', relationSecret).update(canonical).digest('hex').toUpperCase();
    assert.equal(headers.get('X-Open-Signature'), expected);
    return Response.json({ code: '200', data: {
      page: 1, size: 2000, total: '1', totalPages: 1,
      list: [{ studentId: profiles.student.userId, studentName: '关系内学生', counselorId: profiles.employee.userId, deleted: false }]
    } });
  };
  const { api, begin } = await harness(t, {
    mode: 'sso-trial', dataPath: join(directory, 'records.json'), env: relationEnv,
    reply: () => success(current), relationFetch
  });
  const login = async () => {
    const flow = await begin();
    const response = await api(flow.path, flow.cookie);
    return secureCookie(response, 'achievement_sso');
  };
  const studentCookie = await login();
  const studentSession = JSON.parse((await api('/api/session', studentCookie)).text);
  const own = await api('/api/records', studentCookie, { method: 'POST', csrfToken: studentSession.csrfToken,
    body: { type: 'paper', fields: { paperName: '关系范围内成果', journal: '测试刊物' }, submit: true } });
  assert.equal(own.status, 201);

  current = { ...profiles.student, userId: 'DEMO009999', realName: '关系范围外学生' };
  const outsideCookie = await login();
  const outsideSession = JSON.parse((await api('/api/session', outsideCookie)).text);
  const outside = await api('/api/records', outsideCookie, { method: 'POST', csrfToken: outsideSession.csrfToken,
    body: { type: 'paper', fields: { paperName: '关系范围外成果', journal: '测试刊物' }, submit: true } });
  assert.equal(outside.status, 201);

  current = profiles.employee;
  const counselorCookie = await login();
  const counselorSession = JSON.parse((await api('/api/session', counselorCookie)).text);
  assert.equal(counselorSession.role, 'counselor');
  assert.equal(counselorSession.displayName, profiles.employee.realName);
  assert.equal(counselorSession.roleLabel, '辅导员');
  assert.equal(counselorSession.studentNo, '工号 ****678');
  const queue = await api('/api/reviews?scope=all', counselorCookie);
  assert.equal(queue.status, 200);
  const records = JSON.parse(queue.text).records;
  assert.equal(records.length, 1);
  assert.equal(records[0].fields.paperName, '关系范围内成果');
  const reviewStudents = JSON.parse(queue.text).students;
  assert.deepEqual(reviewStudents[records[0].ownerSubject], {
    displayName: '关系内学生', studentNo: profiles.student.userId
  });
  assert.equal(relationCalls.length, 1);
  const request = relationCalls[0];
  const query = new URL(request.url).searchParams;
  assert.equal(query.get('counselorId'), profiles.employee.userId);
  assert.equal(query.get('page'), '1');
  assert.equal(query.get('size'), '2000');
  assert.equal(new URL(request.url).origin, 'https://iaa.test.invalid');
  assert.equal(createHash('sha256').update(profiles.student.userId).digest('hex'), records[0].ownerSubject);
});

test('辅导员关系接口不可用时拒绝审核，不扩大为全量权限', async t => {
  const directory = await mkdtemp(join(import.meta.dirname, '.sso-relation-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = {
    ...adminEnv,
    ACHIEVEMENTS_COUNSELOR_RELATION_ENABLED: 'true',
    IAADP_OPEN_APP_SECRET: 'offline-relation-secret'
  };
  const { api, begin } = await harness(t, {
    mode: 'sso-trial', dataPath: join(directory, 'records.json'), env,
    reply: () => success(profiles.employee),
    relationFetch: async () => { throw new Error('offline'); }
  });
  const flow = await begin();
  const cookie = secureCookie(await api(flow.path, flow.cookie), 'achievement_sso');
  const session = JSON.parse((await api('/api/session', cookie)).text);
  assert.equal(session.role, 'counselor');
  const result = await api('/api/reviews?scope=all', cookie);
  assert.equal(result.status, 503);
  assert.equal(JSON.parse(result.text).code, 'COUNSELOR_RELATION_UNAVAILABLE');
});

test('验收超级管理员可以在学生、辅导员和统计导出身份间切换', async t => {
  const directory = await mkdtemp(join(import.meta.dirname, '.sso-role-switch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { api, begin } = await harness(t, { mode: 'sso-trial', dataPath: join(directory, 'records.json'),
    env: adminEnv, reply: () => success(profiles.superadmin) });
  const flow = await begin();
  const cookie = secureCookie(await api(flow.path, flow.cookie), 'achievement_sso');
  const original = JSON.parse((await api('/api/session', cookie)).text);
  assert.equal(original.role, 'counselor');
  const studentSwitch = await api('/api/role-switch?role=student', cookie, { method: 'POST', csrfToken: original.csrfToken });
  assert.equal(studentSwitch.status, 200);
  const student = JSON.parse(studentSwitch.text);
  assert.equal(student.role, 'student');
  assert.equal(student.testPersona, 'student');
  const options = JSON.parse((await api('/api/records?include=fieldOptions', cookie)).text).fieldOptions;
  assert.equal(options.competitions['C级学科竞赛'].length, 353);
  const created = await api('/api/records', cookie, { method: 'POST', csrfToken: student.csrfToken,
    body: { type: 'competition', fields: { competitionType: '高水平学科竞赛', competitionName: '全国大学生数学竞赛' }, submit: true } });
  assert.equal(created.status, 201);
  const exporterSwitch = await api('/api/role-switch?role=exporter', cookie, { method: 'POST', csrfToken: student.csrfToken });
  assert.equal(exporterSwitch.status, 200);
  const exporter = JSON.parse(exporterSwitch.text);
  assert.equal(exporter.role, 'exporter');
  assert.equal((await api('/api/reviews?scope=all', cookie)).status, 200);
  assert.equal((await api('/api/export/competition', cookie)).status, 200);
  assert.equal((await api('/api/reviews/does-not-matter', cookie, { method: 'POST', csrfToken: exporter.csrfToken })).status, 403);
  const counselorSwitch = await api('/api/role-switch?role=counselor', cookie, { method: 'POST', csrfToken: exporter.csrfToken });
  assert.equal(counselorSwitch.status, 200);
  assert.equal(JSON.parse(counselorSwitch.text).role, 'counselor');
});

test('普通学生和教职工不能使用验收身份切换，切换参数和 CSRF 必须有效', async t => {
  for (const profile of [profiles.student, profiles.employee]) {
    const directory = await mkdtemp(join(import.meta.dirname, '.sso-role-denied-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const { api, begin } = await harness(t, { mode: 'sso-trial', dataPath: join(directory, 'records.json'), env: adminEnv, reply: () => success(profile) });
    const flow = await begin();
    const cookie = secureCookie(await api(flow.path, flow.cookie), 'achievement_sso');
    const session = JSON.parse((await api('/api/session', cookie)).text);
    const denied = await api('/api/role-switch?role=student', cookie, { method: 'POST', csrfToken: session.csrfToken });
    assert.equal(denied.status, 403);
    assert.equal(JSON.parse(denied.text).code, 'ROLE_SWITCH_NOT_ALLOWED');
  }
  const directory = await mkdtemp(join(import.meta.dirname, '.sso-role-denied-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { api, begin } = await harness(t, { mode: 'sso-trial', dataPath: join(directory, 'records.json'), env: adminEnv, reply: () => success(profiles.superadmin) });
  const flow = await begin();
  const cookie = secureCookie(await api(flow.path, flow.cookie), 'achievement_sso');
  const session = JSON.parse((await api('/api/session', cookie)).text);
  assert.equal((await api('/api/role-switch?role=unknown', cookie, { method: 'POST', csrfToken: session.csrfToken })).status, 400);
  assert.equal((await api('/api/role-switch?role=student', cookie, { method: 'POST' })).status, 403);
});

function secureCookie(response, name) {
  const header = response.cookies.find(value => value.startsWith(`${name}=`));
  assert.ok(header, `未签发 ${name}`);
  assert.match(header, /;\s*HttpOnly\b/i);
  assert.match(header, /;\s*Secure\b/i);
  assert.match(header, /;\s*SameSite=Lax\b/i);
  assert.ok(header.includes(`Path=${cookiePath}`));
  assert.doesNotMatch(header, /;\s*Domain=/i);
  return header.split(';')[0];
}

function assertRedacted(response, { error = false } = {}) {
  const data = JSON.stringify(response.headers) + response.text;
  const privateValues = [code, ticket, ssoEnv.ACHIEVEMENTS_IAADP_APP_SECRET];
  for (const person of Object.values(profiles)) {
    privateValues.push(person.userId);
    if (error) privateValues.push(person.realName);
  }
  for (const value of privateValues) assert.ok(!data.includes(value), '响应中包含不应返回的认证材料');
}

for (const [label, env] of [['缺少配置', {}], ['尚未获批', { ...ssoEnv, ACHIEVEMENTS_IAADP_APPROVED: 'false' }]]) {
  test(`统一认证${label}时关闭登录和回调，不降级到演示账号`, async t => {
    const { api, calls } = await harness(t, { env });
    const config = JSON.parse((await api('/api/config')).text);
    assert.equal(config.mode, 'sso');
    assert.equal(config.ssoReady, false);
    assert.equal(config.session, null);
    assert.equal(config.passwordHint, undefined);
    for (const path of ['/api/auth/login', '/api/auth/callback']) {
      const endpoint = await api(path);
      assert.equal(endpoint.status, 503);
      assert.equal(endpoint.headers.location, undefined);
      assertRedacted(endpoint, { error: true });
    }
    assert.equal((await api('/api/demo/login', null, { method: 'POST' })).status, 503);
    assert.equal(calls.length, 0);
  });
}

test('声明已获批但缺少应用配置、来源或回调不匹配时拒绝启动', async t => {
  for (const field of ['APP_KEY', 'APP_SECRET', 'CALLBACK_URL']) {
    const env = { ...ssoEnv };
    delete env[`ACHIEVEMENTS_IAADP_${field}`];
    await assert.rejects(harness(t, { env }));
  }
  const callback = ssoEnv.ACHIEVEMENTS_IAADP_CALLBACK_URL;
  for (const url of [callback.replace('https:', 'http:'), callback.replace('demo.invalid', 'other.invalid'),
    callback.replace('demo.invalid', 'demo.invalid:8443'), `${origin}/api/auth/callback`, `${callback}?extra=1`, `${callback}#part`]) {
    await assert.rejects(harness(t, { env: { ...ssoEnv, ACHIEVEMENTS_IAADP_CALLBACK_URL: url } }));
  }
});

for (const [identity, profile] of Object.entries(profiles)) {
  test(`模拟 ${identity} 仅返回已验证的身份，未授予成果权限，退出后会话失效`, async t => {
    const { api, begin, calls } = await harness(t, { env: adminEnv, reply: () => success(profile) });
    const config = await api('/api/config');
    assertRedacted(config);
    assert.equal(JSON.parse(config.text).ssoReady, true);
    assert.equal(JSON.parse(config.text).session, null);
    const flow = await begin();
    const finish = await api(flow.path, flow.cookie);
    assert.equal(finish.status, 303);
    assert.equal(finish.headers.location, cookiePath);
    assert.equal(finish.headers['referrer-policy'], 'no-referrer');
    assert.equal(finish.headers['cache-control'], 'no-store');
    assertRedacted(finish);
    const cookie = secureCookie(finish, 'achievement_sso');
    assert.equal(calls.length, 1);
    const { url, options } = calls[0];
    assert.equal(url, `${gateway}token`);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(options.body), { code });
    const headers = new Headers(options.headers);
    assert.equal(headers.get('X-Open-AppKey'), ssoEnv.ACHIEVEMENTS_IAADP_APP_KEY);
    assert.ok(headers.get('X-Open-Nonce'));
    assert.match(headers.get('X-Open-Timestamp'), /^\d+$/);
    const secret = ssoEnv.ACHIEVEMENTS_IAADP_APP_SECRET;
    const payload = `X-Open-AppKey=${ssoEnv.ACHIEVEMENTS_IAADP_APP_KEY}&X-Open-Nonce=${headers.get('X-Open-Nonce')}&X-Open-Timestamp=${headers.get('X-Open-Timestamp')}&app_secret=${secret}`;
    const expected = createHmac('sha256', secret).update(payload).digest('hex').toUpperCase();
    assert.equal(headers.get('X-Open-Signature'), expected);
    const session = await api('/api/session', cookie);
    assert.equal(session.status, 200);
    assertRedacted(session);
    const body = JSON.parse(session.text);
    assert.equal(body.identity, identity);
    assert.equal(body.demo, false);
    assert.ok(body.maskedId && body.maskedId !== profile.userId);
    assert.ok(body.maskedId.endsWith(profile.userId.slice(-3)));
    assert.equal(body.role ?? null, null);
    assert.ok(body.csrfToken);
    const restored = await api('/api/config', cookie);
    assertRedacted(restored);
    assert.deepEqual(JSON.parse(restored.text).session, body);
    const management = await api(managementPath, cookie);
    assertRedacted(management, { error: identity !== 'superadmin' });
    if (identity === 'superadmin') {
      assert.equal(management.status, 200);
      const overview = JSON.parse(management.text);
      assert.equal(overview.mode, 'sso');
      assert.equal(overview.businessEnabled, false);
      assert.equal(overview.activeSessions, 1);
    } else {
      assert.equal(management.status, 403);
      assert.equal(JSON.parse(management.text).activeSessions, undefined);
    }
    for (const endpoint of ['/api/records', '/api/reviews', '/api/export/paper']) {
      assert.equal((await api(endpoint, cookie)).status, 403);
    }
    assert.equal((await api('/api/demo/login', cookie, { method: 'POST' })).status, 503);
    const logout = await api('/api/logout', cookie, { method: 'POST', csrfToken: body.csrfToken });
    assert.equal(logout.status, 200);
    assert.equal((await api(managementPath, cookie)).status, 401);
    assert.equal((await api('/api/session', cookie)).status, 401);
    assert.equal(JSON.parse((await api('/api/config', cookie)).text).session, null);
  });
}

test('同一编号也符合普通身份时管理员优先，撤销配置后旧管理会话失效', async t => {
  const env = { ...adminEnv };
  const profile = { ...profiles.employee, userId: profiles.superadmin.userId };
  const { api, begin } = await harness(t, { env, reply: () => success(profile) });
  const anonymous = await api(managementPath);
  assert.equal(anonymous.status, 401);
  assertRedacted(anonymous, { error: true });
  const flow = await begin();
  const cookie = secureCookie(await api(flow.path, flow.cookie), 'achievement_sso');
  assert.equal(JSON.parse((await api('/api/session', cookie)).text).identity, 'superadmin');
  assert.equal((await api(managementPath, cookie)).status, 200);
  delete env.ACHIEVEMENTS_SUPER_ADMIN_USER_ID;
  const revoked = await api(managementPath, cookie);
  assert.equal(revoked.status, 401);
  assertRedacted(revoked, { error: true });
  assert.equal(JSON.parse((await api('/api/config', cookie)).text).session, null);
  env.ACHIEVEMENTS_SUPER_ADMIN_USER_ID = profile.userId;
  assert.equal((await api('/api/session', cookie)).status, 401);
});

test('回调只接受同一浏览器的有效 state，重复或过期回调不会触发换码', async t => {
  const { api, begin, advance, calls } = await harness(t);
  const first = await begin();
  const another = await begin();
  assert.notEqual(first.state, another.state);
  const missing = await api(first.path);
  assert.equal(missing.status, 400);
  assertRedacted(missing, { error: true });
  assert.equal((await api(first.path, another.cookie)).status, 400);
  assert.equal((await api(`/api/auth/callback?code=${code}`, first.cookie)).status, 400);
  assert.equal(calls.length, 0);
  const incomplete = await begin();
  const withoutCode = await api('/api/auth/callback?state=' + incomplete.state, incomplete.cookie);
  assert.equal(withoutCode.status, 400);
  assert.equal(calls.length, 0);
  const active = await begin();
  const attempts = await Promise.all([api(active.path, active.cookie), api(active.path, active.cookie)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [303, 400]);
  assert.equal(calls.length, 1);
  const late = await begin();
  advance(601_000);
  const expired = await api(late.path, late.cookie);
  assert.equal(expired.status, 400);
  assertRedacted(expired, { error: true });
  assert.equal(calls.length, 1);
});

for (const identity of ['student', 'superadmin']) {
  test(`校方身份到期后服务端不再恢复 ${identity} 会话`, async t => {
    const { api, begin, advance } = await harness(t, { env: adminEnv, reply: () => success(profiles[identity]) });
    const flow = await begin();
    const response = await api(flow.path, flow.cookie);
    const cookie = secureCookie(response, 'achievement_sso');
    assert.equal((await api('/api/session', cookie)).status, 200);
    advance(91_000);
    assert.equal((await api(managementPath, cookie)).status, 401);
    assert.equal((await api('/api/session', cookie)).status, 401);
    assert.equal(JSON.parse((await api('/api/config', cookie)).text).session, null);
  });
}

const rejected = [
  ['校方拒绝换码', 401, () => Response.json({ code: '401', message: `${code} ${ticket}`, data: profiles.employee })],
  ['校方暂时不可达', 502, () => { throw new Error(`${code} ${ticket}`); }],
  ['学生已离校', 403, () => success({ ...profiles.student, currentStatus: '毕业' })],
  ['教职工已离职', 403, () => success({ ...profiles.employee, currentStatus: '离职' })],
  ['人员类别与身份不匹配', 403, () => success({ ...profiles.student, roleId: 'TEACHER' })],
  ['缺少人员编号', 403, () => success({ ...profiles.employee, userId: '' })],
  ['未配置管理员且校方身份不属于普通角色', 403, () => success(profiles.superadmin), ssoEnv],
  ['管理员编号仅大小写不同', 403, () => success({ ...profiles.superadmin, userId: 'DEMOADMIN234' })],
  ['管理员编号只匹配前缀', 403, () => success({ ...profiles.superadmin, userId: 'DEMOAdmin2345' })],
  ['校方拒绝管理员换码', 401, () => Response.json({ code: '401', data: { ...profiles.superadmin, expiresIn: 90 } })],
  ['管理员缺少有效姓名', 403, () => success({ ...profiles.superadmin, realName: '  ' })],
  ['管理员缺少有效期', 403, () => success({ ...profiles.superadmin, expiresIn: undefined })],
  ['管理员有效期为零', 403, () => success({ ...profiles.superadmin, expiresIn: 0 })]
];
for (const [label, status, reply, env = adminEnv] of rejected) {
  test(`${label}时不建立会话，不在错误中显示授权码或身份`, async t => {
    const { api, begin, calls } = await harness(t, { reply, env });
    const { cookie, path } = await begin();
    const result = await api(path, cookie);
    assert.equal(result.status, status);
    assertRedacted(result, { error: true });
    assert.equal(result.headers.location, undefined);
    assert.ok(!result.cookies.some(value => /^achievement_sso=[^;]+/.test(value)));
    assert.equal(JSON.parse((await api('/api/config', cookie)).text).session, null);
    assert.equal((await api(path, cookie)).status, 400);
    assert.equal(calls.length, 1);
  });
}



test('浏览器回调失败时返回成果页并清除地址栏的授权参数', async t => {
  for (const [reply, reason] of [[() => success({...profiles.employee, currentStatus:'离职'}), 'auth-denied'],
      [() => { throw new Error('offline'); }, 'auth-unavailable'], [() => Response.json({code:'401'}), 'auth-error']]) {
    const { api, begin } = await harness(t, { reply });
    const {path,cookie} = await begin();
    const result = await api(path, cookie, { accept:'text/html,application/xhtml+xml' });
    assert.equal(result.status,303);
    assert.equal(result.headers.location, cookiePath + '#' + reason);
    assertRedacted(result, {error:true});
  }
});
