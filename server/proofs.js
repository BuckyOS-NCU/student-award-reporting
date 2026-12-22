import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

const fieldsLimit = 64 * 1024;
const MiB = 1024 * 1024;
let activeParsers = 0;

function fail(status, message, code = 'INVALID_PROOF') {
  throw Object.assign(new Error(message), { status, code });
}

async function readBytes(request, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      request.resume();
      fail(413, '提交内容过大，请缩小文件后重试。', 'PAYLOAD_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function parseJson(text) {
  if (Buffer.byteLength(text) > fieldsLimit) fail(413, '表单内容过大。', 'PAYLOAD_TOO_LARGE');
  let data;
  try { data = JSON.parse(text); }
  catch { fail(400, '提交内容无法解析。', 'REQUEST_ERROR'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, '提交内容无效。', 'REQUEST_ERROR');
  return data;
}

export async function readSubmission(request, maxMB = 0) {
  const contentType = request.headers['content-type'] || '';
  const type = contentType.split(';')[0].trim().toLowerCase();
  if (type === 'application/json') {
    const body = parseJson((await readBytes(request, fieldsLimit)).toString('utf8'));
    return { body };
  }
  if (!maxMB || type !== 'multipart/form-data') fail(415, '提交格式不正确。', 'REQUEST_ERROR');
  const bytes = await readBytes(request, maxMB * MiB + fieldsLimit + 4096);
  let form;
  try {
    form = await new Response(bytes, { headers: { 'Content-Type': contentType } }).formData();
  } catch {
    fail(400, '证明材料上传失败，请重新选择文件。');
  }
  const fields = form.get('record');
  const file = form.get('proof');
  if ([...form.keys()].length !== 2 || typeof fields !== 'string' || !(file instanceof File)) {
    fail(400, '每条成果限上传一份 PDF 证明材料。');
  }
  const body = parseJson(fields);
  if (body.removeProof) fail(400, '不能同时上传和移除证明材料。');
  if (!file.size) fail(400, '证明材料不能为空文件。');
  if (file.size > maxMB * MiB) fail(413, `证明材料不能超过 ${maxMB} MB。`, 'PROOF_TOO_LARGE');
  if (!/^.+\.pdf$/i.test(file.name) || /[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(file.name) ||
      !['application/pdf', 'application/octet-stream', ''].includes(file.type)) {
    fail(400, '证明材料仅支持 PDF 文件。');
  }
  if (Buffer.byteLength(file.name) > 255) fail(400, '文件名过长，请缩短后再上传。');
  return { body, file };
}

async function validatePdf(bytes) {
  const invalid = () => fail(400, '无法读取这份 PDF，请打开检查或重新导出后再上传。');
  if (!/^%PDF-\d\.\d\b/.test(bytes.subarray(0, 12).toString('latin1')) ||
      !/%%EOF[\x00\s]*$/.test(bytes.subarray(-1024).toString('latin1'))) invalid();
  if (activeParsers >= 3) fail(503, '正在处理其他证明材料，请稍后再试。', 'PROOF_BUSY');
  const worker = new Worker(new URL('./validate-pdf.js', import.meta.url), {
    workerData: bytes, resourceLimits: { maxOldGenerationSizeMb: 96 }, stdout: true, stderr: true
  });
  activeParsers++;
  let timer;
  try {
    const valid = await new Promise(resolve => {
      timer = setTimeout(() => resolve(false), 8000);
      worker.once('message', resolve);
      worker.once('error', () => resolve(false));
      worker.once('exit', () => resolve(false));
    });
    if (!valid) invalid();
  } finally {
    clearTimeout(timer);
    await worker.terminate();
    activeParsers--;
  }
}

// Store only a generated identifier, display name and size with the record.
// The directory follows DATA_PATH, outside the replaceable application release.
export function proofStore(dataPath) {
  const directory = dataPath + '.proofs';
  const location = proof => {
    if (!/^[a-f0-9-]{36}$/.test(proof.id)) throw new Error('证明材料编号无效');
    return join(directory, proof.id + '.pdf');
  };
  async function discard(proof) {
    try { await unlink(location(proof)); }
    catch (error) {
      if (error.code !== 'ENOENT') console.error('清理已失效的证明材料失败', error.code);
    }
  }
  async function save(file) {
    const bytes = Buffer.from(await file.arrayBuffer());
    await validatePdf(bytes);
    const proof = { id: randomUUID(), name: file.name, size: bytes.length };
    await mkdir(directory, { mode: 0o700, recursive: true });
    await chmod(directory, 0o700);
    try {
      await writeFile(location(proof), bytes, { mode: 0o600, flag: 'wx', flush: true });
    } catch (error) {
      if (error.code !== 'EEXIST') await discard(proof);
      throw error;
    }
    return proof;
  }
  return {
    async reconcile(records) {
      const keep = new Set();
      for (const record of records) {
        if (record.proof?.id) keep.add(record.proof.id + '.pdf');
        if (record.lastReview?.proof?.id) keep.add(record.lastReview.proof.id + '.pdf');
      }
      let entries;
      try { entries = await readdir(directory, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      for (const entry of entries) {
        if (!entry.name.endsWith('.pdf') || keep.has(entry.name)) continue;
        const path = join(directory, entry.name);
        const metadata = await lstat(path);
        if (metadata.isFile()) await unlink(path);
      }
    },
    async commit({ previous, patch, file, removeProof, requireProof }, persist) {
      if (removeProof) patch.proof = null;
      if (requireProof && patch.status === 'submitted' && !file && (removeProof || !previous?.proof)) {
        fail(400, '提交前请上传 PDF 证明材料。', 'PROOF_REQUIRED');
      }
      if (file) patch.proof = await save(file);
      let updated;
      try {
        updated = await persist(patch);
      } catch (error) {
        if (file) await discard(patch.proof);
        throw error;
      }
      // An unsubmitted correction may still need the earlier file for the reviewer.
      const kept = new Set([updated.proof?.id, updated.lastReview?.proof?.id]);
      const old = [previous?.proof, previous?.lastReview?.proof];
      for (const proof of old) {
        if (proof && !kept.has(proof.id)) {
          await discard(proof);
          kept.add(proof.id);
        }
      }
      return updated;
    },
    async download(response, proof) {
      let bytes;
      try { bytes = await readFile(location(proof)); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        fail(404, '找不到这份证明材料，请刷新后重试。', 'NOT_FOUND');
      }
      const filename = encodeURIComponent(proof.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
      response.writeHead(200, {
        'Content-Type': 'application/pdf', 'Content-Length': bytes.length,
        'Content-Disposition': `attachment; filename="proof.pdf"; filename*=UTF-8''${filename}`,
        'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
        'Cross-Origin-Resource-Policy': 'same-origin'
      });
      response.end(bytes);
    }
  };
}
