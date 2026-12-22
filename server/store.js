import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

function demoSeed() {
  const now = new Date().toISOString();
  return {
    records: [
      {
        id: 'DEMO-REC-001',
        ownerSubject: 'demo-student-001',
        type: 'competition',
        fields: {
          competitionName: '演示用：校园创新设计竞赛',
          awardTime: '2026-05',
          awardCategory: '演示类别',
          awardLevel: '演示奖项',
          competitionType: '演示类型',
          notes: '仅用于本地流程体验，不对应真实学生或真实获奖记录。'
        },
        status: 'submitted',
        createdAt: now,
        updatedAt: now,
        history: [{ action: 'seeded_demo', actorSubject: 'system-demo', note: '虚构演示记录', at: now }]
      },
      {
        id: 'DEMO-REC-002',
        ownerSubject: 'demo-student-001',
        type: 'paper',
        fields: {
          paperName: '演示用：学生成果数据治理示例论文',
          journal: '演示刊物',
          publishTime: '2026-06',
          indexing: '演示收录情况'
        },
        status: 'approved',
        createdAt: now,
        updatedAt: now,
        history: [{ action: 'seeded_demo', actorSubject: 'system-demo', note: '虚构演示记录，已通过状态仅用于体验导出', at: now }]
      },
      {
        id: 'DEMO-REC-003',
        ownerSubject: 'demo-student-002',
        type: 'sports',
        fields: {
          eventName: '演示用：校园艺术节作品展示',
          eventCategory: '演示类别',
          awardLevel: '演示奖项',
          awardTime: '2026-04',
          organizer: '演示主办单位',
          studentRank: '1',
          notes: '仅用于验证学生数据隔离，不对应真实活动或学生。'
        },
        status: 'submitted',
        createdAt: now,
        updatedAt: now,
        history: [{ action: 'seeded_demo', actorSubject: 'system-demo', note: '虚构演示记录，关系范围外', at: now }]
      }
    ]
  };
}

export class JsonStore {
  #path;
  #state;
  #pending = Promise.resolve();

  constructor(path, state) {
    this.#path = path;
    this.#state = structuredClone(state);
    for (const record of this.#state.records) {
      // 旧演示记录首次写入前无需改动原文件。
      record.version ??= 1;
      if (!Number.isSafeInteger(record.version) || record.version < 1) {
        throw new Error('演示记录版本无效');
      }
    }
  }

  static async open(path, { seed = demoSeed() } = {}) {
    await mkdir(dirname(path), { recursive: true });
    try {
      const state = JSON.parse(await readFile(path, 'utf8'));
      if (!Array.isArray(state.records)) throw new Error('演示数据文件结构无效');
      return new JsonStore(path, state);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const store = new JsonStore(path, seed);
      await store.#persist(store.#state);
      return store;
    }
  }

  list() {
    return structuredClone(this.#state.records);
  }

  async insert(record) {
    const next = { ...structuredClone(record), version: 1 };
    return this.#serial(async () => {
      if (this.#state.records.some((entry) => entry.id === next.id)) {
        throw Object.assign(new Error('成果编号已存在'), { status: 409, code: 'DUPLICATE_ID' });
      }
      await this.#persist({ ...this.#state, records: [...this.#state.records, next] });
      return structuredClone(next);
    });
  }

  async update(id, changes, expectedVersion) {
    const patch = structuredClone(changes);
    return this.#serial(async () => {
      const index = this.#state.records.findIndex((record) => record.id === id);
      if (index < 0) return null;
      // 在写入队列内比较版本，避免两个请求对同一份旧记录先后作出决定。
      const current = this.#state.records[index];
      if (expectedVersion !== current.version) {
        throw Object.assign(new Error('记录已更新，请刷新后再操作'), { status: 409, code: 'VERSION_CONFLICT' });
      }
      const next = { ...current, ...patch, version: current.version + 1 };
      const records = this.#state.records.slice();
      records[index] = next;
      await this.#persist({ ...this.#state, records });
      return structuredClone(next);
    });
  }

  async #serial(operation) {
    const result = this.#pending.then(operation);
    this.#pending = result.catch(() => {});
    return result;
  }

  async #persist(state) {
    const temporary = `${this.#path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporary, this.#path);
      this.#state = state;
    } catch (error) {
      if (error.code !== 'EEXIST') await unlink(temporary).catch(() => {});
      throw error;
    }
  }
}
