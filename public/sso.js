const byId = (name) => document.getElementById(name);
const views = ['loading', 'unavailable', 'entry', 'verified', 'failure'];
const identityNames = new Map([
  ['student', '学生'], ['employee', '教职工'], ['superadmin', '超级管理员']
]);
const authMessages = new Map([
  ['#auth-error', '本次登录未完成，请重新登录。'],
  ['#auth-denied', '学校未确认在读本科生或在职教职工身份，请核对账号后重新登录。'],
  ['#auth-unavailable', '学校认证服务暂时不可用，请稍后重新登录。']
]);
let authFeedback = authMessages.get(window.location?.hash) || '';
if (authFeedback) window.history.replaceState(window.history.state, '', window.location.pathname);
let csrfToken = null;
let identity = null;
let checkingSession = false;
let signingOut = false;
let generation = 0;

function clearManagement() {
  byId('management').hidden = true;
  byId('management-details').hidden = true;
  byId('refresh-management').disabled = false;
  for (const id of ['management-message', 'school-login', 'active-sessions', 'business-status']) {
    byId(id).textContent = '';
  }
}

function show(view, feedback = '') {
  if (view !== 'verified') {
    csrfToken = null;
    identity = null;
    clearManagement();
    byId('identity-kind').textContent = '';
    byId('masked-id').textContent = '';
  }
  byId('verification-note').hidden = identity === 'superadmin';
  byId('logout-error').textContent = '';
  byId('feedback').textContent = feedback;
  byId('feedback').hidden = !feedback;
  for (const name of views) byId(name).hidden = name !== view;
}

function request(path, options = {}) {
  return fetch(path, {
    cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    signal: AbortSignal.timeout(12000), ...options
  });
}

async function loadConfig() {
  const current = ++generation;
  show('loading');
  try {
    const response = await request('./api/config');
    if (!response.ok) throw new Error();
    const config = await response.json();
    if (current !== generation) return;
    if (config.mode !== 'sso' || typeof config.ssoReady !== 'boolean') throw new Error();
    if (!config.ssoReady) return show('unavailable');
    const session = config.session;
    const feedback = authFeedback;
    authFeedback = '';
    if (session === null) return show('entry', feedback);
    if (session.demo !== false || !identityNames.has(session.identity) ||
        typeof session.csrfToken !== 'string' || !session.csrfToken.trim() ||
        typeof session.maskedId !== 'string' || !/[*•●＊…]/u.test(session.maskedId)) throw new Error();
    csrfToken = session.csrfToken;
    identity = session.identity;
    byId('identity-kind').textContent = identityNames.get(identity);
    byId('masked-id').textContent = session.maskedId;
    show('verified');
    if (identity === 'superadmin') await loadManagement();
  } catch {
    if (current === generation) show('failure');
  }
}

async function loadManagement() {
  if (identity !== 'superadmin' || signingOut || byId('refresh-management').disabled) return;
  const current = generation;
  const stillAuthorized = () => current === generation && identity === 'superadmin';
  clearManagement();
  byId('management').hidden = false;
  byId('refresh-management').disabled = true;
  byId('management-message').textContent = '正在读取系统状态…';
  try {
    const response = await request('./api/session?view=management');
    if (!stillAuthorized()) return;
    if (response.status === 401) return show('entry', '会话已失效，请重新登录。');
    if (response.status === 403) return show('failure');
    if (!response.ok) throw new Error();
    const status = await response.json();
    if (!stillAuthorized()) return;
    if (status.mode !== 'sso' || typeof status.businessEnabled !== 'boolean' ||
        typeof status.schoolLoginEnabled !== 'boolean' || !Number.isSafeInteger(status.activeSessions) ||
        status.activeSessions < 0) throw new Error();
    byId('school-login').textContent = status.schoolLoginEnabled ? '已启用' : '未启用';
    byId('active-sessions').textContent = String(status.activeSessions);
    byId('business-status').textContent = status.businessEnabled ? '已开放' : '未开放';
    byId('management-message').textContent = '';
    byId('management-details').hidden = false;
  } catch {
    if (stillAuthorized()) byId('management-message').textContent = '暂时无法读取系统状态，请刷新重试。';
  } finally {
    if (stillAuthorized()) byId('refresh-management').disabled = false;
  }
}

async function checkSession() {
  if (!csrfToken || signingOut || checkingSession || document.hidden) return;
  const current = generation;
  checkingSession = true;
  try {
    const response = await request('./api/session');
    if (current !== generation) return;
    if (response.status === 401) return show('entry', '会话已失效，请重新登录。');
    if (!response.ok) throw new Error();
    const session = await response.json();
    if (current !== generation) return;
    if (session?.csrfToken !== csrfToken || session.identity !== identity ||
        session.maskedId !== byId('masked-id').textContent || session.demo !== false) {
      await loadConfig();
    }
  } catch {
    if (current === generation) show('failure');
  } finally {
    checkingSession = false;
  }
}

async function logout() {
  if (!csrfToken || signingOut) return;
  const current = ++generation;
  signingOut = true;
  clearManagement();
  byId('logout').disabled = true;
  byId('logout-error').textContent = '';
  try {
    const response = await request('./api/logout', {
      method: 'POST', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' }, body: '{}'
    });
    if (current !== generation) return;
    if (response.status === 401) return show('entry', '会话已失效，请重新登录。');
    if (!response.ok) throw new Error();
    show('entry', '已退出本系统，学校单点登录可能仍然有效。');
  } catch {
    if (current === generation && identity === 'superadmin') return show('failure');
    if (current === generation) byId('logout-error').textContent = '未能确认退出结果，请再次点击退出本系统。';
  } finally {
    signingOut = false;
    byId('logout').disabled = false;
  }
}

byId('retry').addEventListener('click', loadConfig);
byId('refresh-management').addEventListener('click', loadManagement);
byId('logout').addEventListener('click', logout);
document.addEventListener('visibilitychange', checkSession);
window.addEventListener('focus', checkSession);
window.addEventListener('pagehide', () => { generation++; show('loading'); });
window.addEventListener('pageshow', (event) => { if (event.persisted) loadConfig(); });
setInterval(checkSession, 30000);
loadConfig();
