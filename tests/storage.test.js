import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import { JsonStore } from '../server/store.js';
import { achievementTypes, cleanFields } from '../server/catalog.js';
import { makeWorkbook } from '../server/export.js';

const templates = fileURLToPath(new URL('../资料/报表模板/', import.meta.url));
const fixture = { id: 'demo-record', status: 'submitted', history: [], fields: { name: '虚构演示' } };

async function temporaryStore(t) {
  const dir = await mkdtemp(join(import.meta.dirname, '.demo-store-'));
  const path = join(dir, 'records.json');
  t.after(async () => {
    await unlink(path).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(dir);
  });
  const input = JSON.stringify({ records: [fixture] });
  await writeFile(path, input);
  const store = await JsonStore.open(path);
  assert.equal(await readFile(path, 'utf8'), input);
  return { store, path, dir };
}

test('legacy records start at version 1 and only one concurrent review can commit', async (t) => {
  const { store, path } = await temporaryStore(t);
  const [initial] = store.list();
  assert.equal(initial.version, 1);
  const [approve, sendBack] = await Promise.allSettled([
    store.update(initial.id, { status: 'approved', history: ['approve'] }, initial.version),
    store.update(initial.id, { status: 'returned', history: ['return'] }, initial.version)
  ]);
  assert.equal(approve.status, 'fulfilled');
  assert.equal(approve.value.version, 2);
  assert.equal(sendBack.status, 'rejected');
  assert.equal(sendBack.reason.status, 409);
  assert.equal(sendBack.reason.code, 'VERSION_CONFLICT');
  await assert.rejects(store.update(initial.id, { status: 'draft' }), { status: 409 });
  assert.deepEqual((await JsonStore.open(path)).list(), [approve.value]);
  const created = await store.insert({ ...fixture, id: 'demo-new', version: 99 });
  assert.equal(created.version, 1);
  created.fields.name = '虚构改动';
  assert.deepEqual(store.list()[1].fields, fixture.fields);
});

test('a failed file replacement never publishes changes or poisons later writes', async (t) => {
  const { store, path, dir } = await temporaryStore(t);
  const old = store.list();
  // 用空目录替代测试目标文件，使临时文件写入成功，最后的原子替换失败。
  await unlink(path);
  await mkdir(path);
  try {
    await assert.rejects(store.update(fixture.id, { status: 'approved' }, 1));
    await assert.rejects(store.insert({ ...fixture, id: 'demo-failed' }));
    assert.deepEqual(store.list(), old);
    assert.deepEqual(await readdir(dir), ['records.json']);
  } finally {
    await rmdir(path);
  }
  const result = await store.update(fixture.id, { status: 'returned' }, 1);
  assert.equal(result.version, 2);
  assert.deepEqual((await JsonStore.open(path)).list(), [result]);
});

test('field validation accepts partial drafts and rejects ambiguous types and invalid XML text', () => {
  for (const type of [null, ['paper'], 'constructor', 'toString', '__proto__', 'other']) {
    assert.throws(() => cleanFields(type, {}), /成果类型/);
  }
  for (const fields of [null, [], { other: '演示' }, { paperName: 1 }, { paperName: null }, { paperName: [] },
    { paperName: '演示\u0000' }, { paperName: '\ud800' }, { paperName: '名'.repeat(2001) }]) {
    assert.throws(() => cleanFields('paper', fields));
  }
  assert.deepEqual(cleanFields('paper', { paperName: '  演示📚  ' }), {
    paperName: '演示📚', journal: '', publishTime: '', indexing: ''
  });
});

const columns = {
  competition: ['competitionName', 'awardTime', 'awardCategory', 'awardLevel', 'competitionType', 'notes'],
  sports: ['eventName', 'eventCategory', 'awardLevel', 'awardTime', 'organizer', 'studentRank', 'notes'],
  paper: ['paperName', 'journal', 'publishTime', 'indexing'],
  patent: ['name', 'category', 'authorizationNo', 'approvalTime', 'firstInventor']
};

for (const [type, keys] of Object.entries(columns)) {
  test(`原模板导出 ${type} 保留原表头、全部列顺序和文本`, async () => {
    const student = { displayName: '演示学生', studentNo: '00001' };
    const original = unzipSync(await readFile(join(templates, achievementTypes[type].template)));
    const text = '=演示📚 $& $$ $\' $` <例> "研究"\r\n续行';
    const fields = Object.fromEntries(keys.map((key, i) => [key, i ? `演示${key}` : text]));
    const result = unzipSync(await makeWorkbook(type, [{ type, fields }, { type, fields }], student, templates));
    const sheetPath = 'xl/worksheets/sheet1.xml';
    assert.deepEqual(Object.keys(result).sort(), Object.keys(original).sort());
    for (const path of Object.keys(original)) {
      if (path !== sheetPath) assert.deepEqual(result[path], original[path]);
    }
    const sheet = strFromU8(result[sheetPath]);
    const row = /<row\b[^>]*r="1"[^>]*>.*?<\/row>/s;
    assert.equal(sheet.match(row)[0], strFromU8(original[sheetPath]).match(row)[0]);
    assert.ok(sheet.includes(`<dimension ref="A1:${String.fromCharCode(67 + keys.length)}3"/>`));
    assert.equal((sheet.match(/<\/sheetData>/g) ?? []).length, 1);
    assert.doesNotMatch(sheet, /<f\b/);
    const cells = [...sheet.matchAll(/<c r="([A-Z][23])" t="inlineStr"><is><t xml:space="preserve">([^<]*)<\/t><\/is><\/c>/g)];
    const values = [student.studentNo, student.displayName, ...keys.map((key) => fields[key]), student.displayName];
    const actual = cells.map(([, ref, raw]) => [ref, raw.replaceAll('&#13;', '\r').replaceAll('&quot;', '"')
      .replaceAll('&apos;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')]);
    const expected = [2, 3].flatMap((number) => values.map((value, i) => [`${String.fromCharCode(65 + i)}${number}`, value]));
    assert.deepEqual(actual, expected);
  });
}
