import { createHash, createHmac, randomUUID } from 'node:crypto';

const defaultBaseUrl = 'https://iaa.ncu.edu.cn';
const queryPath = '/openapi/v1/academic/counselors/query';
const maxPageSize = 2000;
const maxPages = 1000;

export const subjectDigest = value => createHash('sha256').update(value).digest('hex');

function fail(status, code, message) {
  throw Object.assign(new Error(message), { status, code });
}

function cleanSetting(value, fallback = '') {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function signedRequest({ baseUrl, appKey, appSecret, path, query, now, fetchImpl }) {
  const timestamp = String(now());
  const nonce = randomUUID();
  const headers = {
    'X-Open-AppKey': appKey,
    'X-Open-Nonce': nonce,
    'X-Open-Timestamp': timestamp
  };
  const values = Object.entries({ ...headers, ...query }).filter(([, value]) => value !== '' && value !== null && value !== undefined);
  const canonical = values.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`).join('&');
  headers['X-Open-Signature'] = createHmac('sha256', appSecret)
    .update(`${canonical}&app_secret=${appSecret}`).digest('hex').toUpperCase();
  const url = new URL(path, `${baseUrl.replace(/\/$/u, '')}/`);
  for (const [key, value] of Object.entries(query)) if (value !== '' && value !== null && value !== undefined) {
    url.searchParams.set(key, value);
  }
  return fetchImpl(url, {
    method: 'GET',
    headers: { ...headers, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(10000)
  });
}

function relationList(payload) {
  const data = payload?.data;
  if (!data || !Array.isArray(data.list)) fail(502, 'COUNSELOR_RELATION_INVALID', '学校辅导员关系接口返回格式异常。');
  return { data, list: data.list };
}

function rowHasCounselor(row, counselorId) {
  const ids = typeof row?.counselorId === 'string' ? row.counselorId.split(',').map(value => value.trim()) : [];
  if (ids.includes(counselorId)) return true;
  return Array.isArray(row?.counselors) && row.counselors.some(item => item?.counselorId === counselorId);
}

export function createCounselorDirectory({ env = process.env, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const enabled = env.ACHIEVEMENTS_COUNSELOR_RELATION_ENABLED === 'true';
  const baseUrl = cleanSetting(env.IAADP_OPEN_API_BASE_URL, defaultBaseUrl);
  const appKey = cleanSetting(env.IAADP_OPEN_APP_KEY, 'jwc_smart_app');
  const appSecret = cleanSetting(env.IAADP_OPEN_APP_SECRET || env.ACHIEVEMENTS_RELATION_APP_SECRET);
  const ready = enabled && Boolean(appSecret) && typeof fetchImpl === 'function';
  const cacheTtl = Math.min(10 * 60 * 1000, Math.max(5 * 1000, Number(env.ACHIEVEMENTS_COUNSELOR_RELATION_CACHE_MS || 60 * 1000)));
  const cache = new Map();

  async function requestPage(query) {
    if (!ready) fail(503, 'COUNSELOR_RELATION_NOT_CONFIGURED', '辅导员关系接口尚未配置。');
    let response;
    try {
      response = await signedRequest({ baseUrl, appKey, appSecret, path: queryPath, query, now, fetchImpl });
    } catch (error) {
      if (error?.status) throw error;
      fail(503, 'COUNSELOR_RELATION_UNAVAILABLE', '暂时无法连接学校辅导员关系接口。');
    }
    if (!response.ok) fail(503, 'COUNSELOR_RELATION_UNAVAILABLE', '学校辅导员关系接口暂时不可用。');
    let payload;
    try { payload = await response.json(); } catch { fail(502, 'COUNSELOR_RELATION_INVALID', '学校辅导员关系接口返回格式异常。'); }
    if (String(payload?.code) !== '200') fail(503, 'COUNSELOR_RELATION_REJECTED', '学校辅导员关系接口未接受请求。');
    return relationList(payload);
  }

  async function scopeForCounselor(counselorId) {
    if (typeof counselorId !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/u.test(counselorId)) {
      fail(403, 'COUNSELOR_ID_MISSING', '当前教职工身份缺少有效辅导员工号。');
    }
    const cached = cache.get(counselorId);
    if (cached && cached.expires > now()) {
      return { subjects: new Set(cached.subjects), students: new Map(cached.students) };
    }
    const subjects = new Set();
    const students = new Map();
    let page = 1;
    let totalPages = 1;
    while (page <= totalPages && page <= maxPages) {
      const { data, list } = await requestPage({ counselorId, page: String(page), size: String(maxPageSize) });
      for (const row of list) {
        if (row?.deleted === true || !rowHasCounselor(row, counselorId)) continue;
        if (typeof row.studentId === 'string' && /^[A-Za-z0-9_.-]{1,64}$/u.test(row.studentId)) {
          const subject = subjectDigest(row.studentId);
          subjects.add(subject);
          const displayName = typeof row.studentName === 'string' && row.studentName.trim()
            ? row.studentName.trim() : '认证学生';
          students.set(subject, { displayName, studentNo: row.studentId });
        }
      }
      const reported = Number(data.totalPages);
      if (Number.isSafeInteger(reported) && reported > maxPages) {
        fail(503, 'COUNSELOR_RELATION_TOO_LARGE', '辅导员关系数据量超出单次审核范围。');
      }
      totalPages = Number.isSafeInteger(reported) && reported > 0 ? reported : page;
      page += 1;
    }
    if (page <= totalPages) fail(503, 'COUNSELOR_RELATION_TOO_LARGE', '辅导员关系数据量超出单次审核范围。');
    cache.set(counselorId, { subjects: new Set(subjects), students: new Map(students), expires: now() + cacheTtl });
    return { subjects, students };
  }

  async function subjectsForCounselor(counselorId) {
    return (await scopeForCounselor(counselorId)).subjects;
  }

  return {
    ready,
    scopeForCounselor,
    subjectsForCounselor,
    clear(counselorId) { if (counselorId) cache.delete(counselorId); else cache.clear(); }
  };
}
