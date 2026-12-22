// 南昌大学智慧教务 server/iaadp.js 的校方协议实现。保留签名、换码和校方身份判断。
// 本系统单独校验回调地址、维护登录状态和会话，不依赖教务数据库或管理员名单。
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const gateway = 'https://iaa.ncu.edu.cn/openapi/v1/auth/sso/';

export const subjectDigest = value => createHash('sha256').update(value).digest('hex');
const digest = subjectDigest;
const random = () => randomBytes(32).toString('base64url');

export function signedHeaders({ key, secret }, timestamp = Date.now(), nonce = randomUUID()) {
  const headers = {
    'X-Open-AppKey': key, 'X-Open-Nonce': nonce, 'X-Open-Timestamp': String(timestamp),
  };
  const canonical = Object.keys(headers).sort().map(name => `${name}=${headers[name]}`).join('&');
  const signature = createHmac('sha256', secret).update(`${canonical}&app_secret=${secret}`).digest('hex').toUpperCase();
  return { ...headers, 'X-Open-Signature': signature, 'Content-Type': 'application/json' };
}

function redirect(res, location) {
  res.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  res.end();
}

function fail(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

// This grant belongs exclusively to the achievements application. Only a verified
// gateway response can establish this principal. No portal role is imported.
function configuredAdmin(env) {
  const ids = [env.ACHIEVEMENTS_SUPER_ADMIN_USER_ID, env.ACHIEVEMENTS_SUPER_ADMIN_USER_IDS]
    .filter(value => typeof value === 'string').flatMap(value => value.split(','))
    .map(value => value.trim()).filter(value => /^[A-Za-z0-9_.-]{1,64}$/.test(value));
  return ids.length ? ids : [];
}

function authorizedIdentity(data, env, businessEnabled = false, relationshipEnabled = false) {
  const { userId, realName, userType, roleId, currentStatus, expiresIn } = data ?? {};
  const administrator = typeof userId === 'string' && configuredAdmin(env).includes(userId);
  const student = userType === 'UNDERGRADUATE' && roleId === 'STUDENT' && currentStatus === '在读';
  const teacher = userType === 'TEACHER' && roleId === 'TEACHER' && currentStatus === '在职';
  if (typeof userId !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(userId) ||
      typeof realName !== 'string' || !realName.trim() || realName.length > 100 ||
      !Number.isInteger(expiresIn) || expiresIn < 1 || (!administrator && !student && !teacher)) {
    fail(403, 'ROLE_NOT_ALLOWED', '学校未返回可核验的在读学生或在职教职工身份。');
  }
  const identity = administrator ? 'superadmin' : student ? 'student' : 'employee';
  const maskedId = userId.length > 4 ? '****' + userId.slice(-3) : '****';
  const counselor = teacher && relationshipEnabled;
  const ownName = realName.trim();
  const principal = businessEnabled && (student || administrator || counselor) ? {
    role: student ? 'student' : 'counselor',
    subject: digest(userId),
    rootSubject: digest(userId),
    displayName: student || counselor ? ownName : '成果系统超级管理员',
    roleLabel: student ? '学生' : counselor ? '辅导员' : '超级管理员',
    studentNo: student ? `学号 ${maskedId}` : counselor ? `工号 ${maskedId}` : null,
    ...(counselor ? { relationKey: userId } : {})
  } : null;
  return { identity, maskedId, ttl: Math.min(7200, expiresIn), grant: administrator ? digest(userId) : null, principal };
}

async function exchangeCode(code, config, exchangeFetch, env, businessEnabled, relationshipEnabled) {
  let result;
  try {
    const response = await exchangeFetch(new URL('token', gateway), {
      method: 'POST', headers: signedHeaders(config), body: JSON.stringify({ code }),
      signal: AbortSignal.timeout(10000), redirect: 'error',
    });
    if (response.ok) result = await response.json();
  } catch {
    fail(502, 'SSO_GATEWAY_UNAVAILABLE', '暂时无法连接学校认证服务，请重新登录。');
  }
  if (String(result?.code) !== '200') fail(401, 'SSO_CODE_REJECTED', '学校认证服务未接受该授权码，请重新登录。');
  return authorizedIdentity(result.data, env, businessEnabled, relationshipEnabled);
}

function authorize(res, config, state) {
  const target = new URL('authorize', gateway);
  target.search = new URLSearchParams({ clientId: config.key, redirectUri: config.callback, mode: config.mode, state });
  return redirect(res, target.href);
}

const flowLifetime = 600;
const tokenShape = /^[A-Za-z0-9_-]{43}$/;

function schoolConfig({ publicOrigin, cookiePath, secureCookie }, env) {
  if (env.ACHIEVEMENTS_IAADP_APPROVED !== 'true') return null;
  const key = env.ACHIEVEMENTS_IAADP_APP_KEY;
  const secret = env.ACHIEVEMENTS_IAADP_APP_SECRET;
  const callback = env.ACHIEVEMENTS_IAADP_CALLBACK_URL;
  const mode = env.ACHIEVEMENTS_IAADP_MODE ?? 'cas';
  if (!key?.trim() || !secret?.trim() || /[\r\n]/.test(key + secret) || !['all', 'cas'].includes(mode)) {
    throw new Error('成果系统统一认证客户端配置不完整。');
  }
  if (!publicOrigin || !secureCookie || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(cookiePath)) {
    throw new Error('统一认证需要 HTTPS 来源、安全 Cookie 和有效的应用路径。');
  }
  const origin = new URL(publicOrigin);
  if (origin.protocol !== 'https:' || origin.origin !== publicOrigin ||
      callback !== `${publicOrigin}${cookiePath}api/auth/callback`) {
    throw new Error('校方登记回调必须与成果系统的 HTTPS 来源、端口和回调路径完全一致。');
  }
  return { key, secret, mode, callback, host: origin.host, landing: cookiePath };
}

function readCookie(req, name) {
  const parts = (req.headers.cookie ?? '').split(';').map(p => p.trim()).filter(p => p.startsWith(name + '='));
  const value = parts.length === 1 ? parts[0].slice(name.length + 1) : '';
  return tokenShape.test(value) ? value : '';
}

// One isolated process. No school response, name, or clear-text school ID is stored.
export function createSchoolLogin({ publicOrigin, cookiePath, secureCookie, now, ssoEnv, exchangeFetch,
  businessEnabled = false, businessConfig = null, relationshipEnabled = false }) {
  const config = schoolConfig({ publicOrigin, cookiePath, secureCookie }, ssoEnv);
  const startedAt = new Date(now()).toISOString();
  const flows = new Map();
  const sessions = new Map();
  const cookie = (name, value, seconds) => `${name}=${value}; Path=${cookiePath}; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`;
  const clearFlow = cookie('achievement_flow', '', 0);
  const clearSession = cookie('achievement_sso', '', 0);
  function validSession(record, time) {
    if (!record || record.expires <= time) return false;
    if (record.view.identity !== 'superadmin') return true;
    const adminIds = configuredAdmin(ssoEnv);
    return adminIds.some(id => record.grant === digest(id));
  }
  const purge = () => {
    const time = now();
    for (const [id, expires] of flows) if (expires <= time) flows.delete(id);
    for (const [id, record] of sessions) if (!validSession(record, time)) sessions.delete(id);
  };
  function validSite(req) {
    return req.headers.host === config.host && req.headers['x-forwarded-proto'] === 'https';
  }
  function currentRecord(req) {
    const id = digest(readCookie(req, 'achievement_sso'));
    const value = sessions.get(id);
    if (!validSession(value, now())) {
      sessions.delete(id);
      return null;
    }
    return value;
  }
  function current(req) { return currentRecord(req)?.view ?? null; }
  function invalid() { fail(400, 'INVALID_SSO_CALLBACK', '本次登录已失效，请返回成果系统重新登录。'); }

  let onBusiness = null;
  const schoolRequest = async function (req, res, url, json) {
    const path = url.pathname;
    const authRoute = path === '/api/auth/login' || path === '/api/auth/callback';
    if (path.startsWith('/api/demo/')) fail(503, 'DEMO_LOGIN_DISABLED', '演示登录已关闭。');
    if (config && !validSite(req)) fail(403, 'ORIGIN_REJECTED', '请从已登记的成果系统地址访问。');
    if (path === '/api/config' && req.method === 'GET') {
      return json(res, 200, {
        ...(businessEnabled && businessConfig ? businessConfig : {}),
        mode: businessEnabled ? 'sso-trial' : 'sso', ssoReady: Boolean(config), session: current(req)
      });
    }
    if (authRoute && !config) fail(503, 'SSO_NOT_CONFIGURED', '学校统一认证尚未配置。');
    if (authRoute && req.method !== 'GET') fail(405, 'METHOD_NOT_ALLOWED', '请使用 GET。');
    if (path === '/api/auth/login') {
      purge();
      if (flows.size >= 4096) fail(503, 'BUSY', '登录请求较多，请稍后重试。');
      flows.delete(digest(readCookie(req, 'achievement_flow')));
      sessions.delete(digest(readCookie(req, 'achievement_sso')));
      const state = random();
      flows.set(digest(state), now() + flowLifetime * 1000);
      res.setHeader('Set-Cookie', [cookie('achievement_flow', state, flowLifetime), clearSession]);
      return authorize(res, config, state);
    }
    if (path === '/api/auth/callback') {
      const values = url.searchParams;
      const state = values.get('state') || '';
      const code = values.get('code') || '';
      const bound = readCookie(req, 'achievement_flow');
      if (values.has('error') || values.getAll('code').length !== 1 || values.getAll('state').length !== 1 ||
          !tokenShape.test(state) || !bound || !timingSafeEqual(Buffer.from(state), Buffer.from(bound)) ||
          !/^oac_[A-Za-z0-9_-]{8,200}$/.test(code)) invalid();
      const id = digest(state);
      const expires = flows.get(id);
      // Consume synchronously before the first await, including on a gateway error.
      flows.delete(id);
      res.setHeader('Set-Cookie', clearFlow);
      if (!expires || expires <= now()) invalid();
      const { identity, maskedId, ttl, grant, principal } =
        await exchangeCode(code, config, exchangeFetch, ssoEnv, businessEnabled, relationshipEnabled);
      if (sessions.size >= 8192) fail(503, 'BUSY', '会话繁忙，请稍后重试。');
      const token = random();
      sessions.delete(digest(readCookie(req, 'achievement_sso')));
      sessions.set(digest(token), {
        grant, principal, expires: now() + ttl * 1000,
        view: { identity, maskedId, demo: false, csrfToken: random(),
          ...(principal ? { role: principal.role, displayName: principal.displayName, roleLabel: principal.roleLabel, studentNo: principal.studentNo,
            businessTest: true } : {}) }
      });
      res.appendHeader('Set-Cookie', cookie('achievement_sso', token, ttl));
      return redirect(res, config.landing);
    }
    const session = current(req);
    if (!session) fail(401, 'NO_SESSION', '请先通过学校统一身份认证。');
    if (path === '/api/session' && req.method === 'GET') {
      if (url.searchParams.get('view') === 'management') {
        if (session.identity !== 'superadmin') fail(403, 'ADMIN_REQUIRED', '仅限成果系统超级管理员。');
        purge();
        return json(res, 200, {
          mode: businessEnabled ? 'sso-trial' : 'sso', schoolLoginEnabled: Boolean(config), startedAt,
          activeSessions: sessions.size, businessEnabled
        });
      }
      return json(res, 200, session);
    }
    if (path === '/api/role-switch' && req.method === 'POST') {
      if (!businessEnabled || session.identity !== 'superadmin') {
        fail(403, 'ROLE_SWITCH_NOT_ALLOWED', '仅限成果系统超级管理员的验收模拟身份。');
      }
      if (req.headers.origin !== publicOrigin || req.headers['x-csrf-token'] !== session.csrfToken) {
        fail(403, 'REQUEST_REJECTED', '身份切换校验失败，请刷新重试。');
      }
      const record = currentRecord(req);
      const role = url.searchParams.get('role');
      if (!record?.principal || !['student', 'counselor', 'exporter'].includes(role)) {
        fail(400, 'INVALID_TEST_ROLE', '请选择有效的验收模拟身份。');
      }
      const rootSubject = record.principal.rootSubject ?? record.principal.subject;
      const studentRole = role === 'student';
      const displayName = studentRole ? '验收模拟学生' : role === 'exporter' ? '验收统计导出员' : '验收模拟辅导员';
      const roleLabel = studentRole ? '学生' : role === 'exporter' ? '统计导出员' : '辅导员';
      const studentNo = studentRole ? '验收模拟学号' : null;
      record.principal = {
        ...record.principal, role, roleLabel,
        subject: studentRole ? digest(`${rootSubject}:acceptance-student`) : rootSubject,
        rootSubject, displayName, studentNo
      };
      record.view = {
        ...record.view, role, roleLabel, displayName, studentNo,
        testPersona: role, businessTest: true
      };
      return json(res, 200, record.view);
    }
    if (path === '/api/logout' && req.method === 'POST') {
      if (req.headers.origin !== publicOrigin || req.headers['x-csrf-token'] !== session.csrfToken) {
        fail(403, 'REQUEST_REJECTED', '退出校验失败，请刷新重试。');
      }
      sessions.delete(digest(readCookie(req, 'achievement_sso')));
      flows.delete(digest(readCookie(req, 'achievement_flow')));
      return json(res, 200, { ok: true }, { 'Set-Cookie': [clearSession, clearFlow] });
    }
    if (businessEnabled && onBusiness) return onBusiness(req, res, url, json, session);
    fail(403, 'BUSINESS_NOT_ENABLED', '本次仅核验学校身份，尚未开放成果业务。');
  };
  schoolRequest.setBusinessHandler = handler => { onBusiness = handler; };
  schoolRequest.currentSession = current;
  schoolRequest.currentBusinessSession = req => {
    const value = currentRecord(req);
    if (!value) return null;
    const principal = value.principal ?? {};
    return value ? {
      ...value.view,
      role: principal.role,
      subject: principal.subject,
      rootSubject: principal.rootSubject,
      displayName: principal.displayName,
      roleLabel: principal.roleLabel,
      studentNo: principal.studentNo,
      ...(principal.relationKey ? { relationKey: principal.relationKey } : {})
    } : null;
  };
  schoolRequest.originMatches = validSite;
  return schoolRequest;
}
