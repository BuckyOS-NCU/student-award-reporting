import { randomBytes, timingSafeEqual } from 'node:crypto';

// All demo identities, including the fixtures used for isolation tests, are fictitious.
const student = { role: 'student', subject: 'demo-student-001', displayName: '演示学生甲', studentNo: 'DEMO-S-001', account: 'student-demo' };
const counselor = { role: 'counselor', subject: 'demo-counselor-001', displayName: '演示辅导员乙', account: 'counselor-demo' };
const other = { role: 'student', subject: 'demo-student-002', displayName: '演示学生丙', studentNo: 'DEMO-S-002', account: 'student-isolation-test' };
const localPassword = 'demo1234';
const lifetime = 3600;

export function demoRoster(allowIsolationTestAccount) {
  const profiles = allowIsolationTestAccount ? [student, counselor, other] : [student, counselor];
  const assignments = new Map([[counselor.subject, new Set([student.subject])]]);
  const accounts = new Map(profiles.map(profile => [profile.account, profile]));
  const students = new Map(profiles.filter(p => p.role === 'student').map(p => [p.subject, p]));
  return {
    accounts,
    students,
    assigned(session, owner) {
      return session.role === 'counselor' && assignments.get(session.subject)?.has(owner) === true;
    }
  };
}

export function createAuth({ mode, roster, cookiePath, secureCookie, publicOrigin, passwords, now }) {
  if (!['demo', 'trial', 'sso'].includes(mode)) throw new Error('不支持的 APP_MODE');
  if (!/^\/(?:[a-zA-Z0-9_-]+\/)*$/.test(cookiePath)) throw new Error('COOKIE_PATH 无效');
  if (publicOrigin) {
    const origin = new URL(publicOrigin);
    if (origin.origin !== publicOrigin || origin.protocol !== 'https:') throw new Error('PUBLIC_ORIGIN 应为完整 HTTPS 来源，不带路径');
  }
  if (mode === 'trial') {
    if (!publicOrigin || !secureCookie || cookiePath === '/') throw new Error('远程测试需要 HTTPS 来源、安全 Cookie 和独立路径');
    const valid = value => typeof value === 'string' && value.trim().length >= 16 && value.length <= 256;
    if (!valid(passwords.student) || !valid(passwords.counselor) || passwords.student === passwords.counselor) {
      throw new Error('请为两个测试账号分别设置不同的随机口令，长度 16 至 256 字符');
    }
  }
  const sessions = new Map();
  const attempts = new Map();
  function prune() {
    const t = now();
    for (const [id, session] of sessions) if (session.expires <= t) sessions.delete(id);
    for (const [key, value] of attempts) if (value.until <= t) attempts.delete(key);
  }
  function cookie(token) {
    return `achievement_demo=${token}; Path=${cookiePath}; Max-Age=${token ? lifetime : 0}; HttpOnly; SameSite=Lax${secureCookie ? '; Secure' : ''}`;
  }
  function identify(request) {
    const token = request.headers.cookie?.match(/(?:^|;\s*)achievement_demo=([a-zA-Z0-9_-]{43})(?:;|$)/)?.[1];
    const session = sessions.get(token);
    if (session && session.expires <= now()) sessions.delete(token);
    return { session: sessions.get(token), token };
  }
  function originMatches(request) {
    const host = request.headers.host;
    if (mode === 'demo') {
      const local = ['127.0.0.1', 'localhost'].map(name => `${name}:${request.socket.localPort}`);
      return local.includes(host) && request.headers.origin === `http://${host}`;
    }
    return Boolean(publicOrigin) && `https://${host}` === publicOrigin && request.headers.origin === publicOrigin && request.headers['x-forwarded-proto'] === 'https';
  }
  function login(request, body, previous) {
    prune();
    const key = mode === 'trial' ? request.headers['x-real-ip'] || request.socket.remoteAddress : request.socket.remoteAddress;
    const attempt = attempts.get(key) || { count: 0, until: now() + 60000 };
    if (attempt.count >= 10) return { error: 429, message: '登录尝试过多，请稍后再试。' };
    const profile = roster.accounts.get(body.account);
    const expected = mode === 'demo' ? localPassword : passwords[profile?.role || 'student'];
    const received = typeof body.password === 'string' ? Buffer.from(body.password) : Buffer.alloc(0);
    const target = Buffer.from(expected);
    if (!profile || received.length !== target.length || !timingSafeEqual(received, target)) {
      attempt.count++;
      attempts.set(key, attempt);
      return { error: 401, message: '账号或密码不正确，请重新输入。' };
    }
    attempts.delete(key);
    const token = randomBytes(32).toString('base64url');
    const session = { ...profile, demo: true, csrfToken: randomBytes(24).toString('base64url'), expires: now() + lifetime * 1000 };
    sessions.delete(previous);
    if (sessions.size >= 1000) sessions.delete(sessions.keys().next().value);
    sessions.set(token, session);
    return { session, cookie: cookie(token) };
  }
  return {
    identify, originMatches, login,
    passwordHint: mode === 'demo' ? localPassword : undefined,
    logout(token) { sessions.delete(token); return cookie(''); }
  };
}
