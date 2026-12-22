import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { achievementTypes } from './catalog.js';

function xmlDecode(value) {
  return value.replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function xmlEscape(value) {
  // Excel 将 _xHHHH_ 视为字符转义，先保护用户原文中的同名序列。
  return String(value ?? '').replace(/_(?=x[\da-f]{4}_)/gi, '_x005F_')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;').replace(/\r/g, '&#13;');
}

function cellColumn(index) {
  let result = '';
  for (let value = index; value > 0; value = Math.floor((value - 1) / 26)) {
    result = String.fromCharCode(65 + ((value - 1) % 26)) + result;
  }
  return result;
}

function readSharedStrings(xml) {
  return [...xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((item) =>
    [...item[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((part) => xmlDecode(part[1])).join('')
  );
}

function readHeaderRow(sheetXml, sharedStrings) {
  const rows = [...sheetXml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)];
  if (rows.length !== 1 || !/\br="1"/.test(rows[0][1])) throw new Error('需要只含一行表头的空白模板');
  const cells = [...rows[0][2].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)];
  return cells.map((cell, column) => {
    const ref = cell[1].match(/\br="([^"]+)"/)?.[1];
    if (ref !== `${cellColumn(column + 1)}1`) throw new Error('模板表头列不连续');
    const type = cell[1].match(/\bt="([^"]+)"/)?.[1];
    const raw = cell[2].match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? '';
    return type === 's' && /^\d+$/.test(raw) ? sharedStrings[Number(raw)] ?? '' : xmlDecode(raw);
  });
}

function inlineCell(reference, value) {
  return `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`;
}

export async function makeWorkbook(type, records, students, templateDirectory) {
  if (typeof type !== 'string' || !Object.hasOwn(achievementTypes, type)) throw new Error('未知成果类型');
  const definition = achievementTypes[type];
  const archive = unzipSync(await readFile(join(templateDirectory, definition.template)));
  const sharedStringsXml = strFromU8(archive['xl/sharedStrings.xml']);
  const sheetPath = 'xl/worksheets/sheet1.xml';
  let sheetXml = strFromU8(archive[sheetPath]);
  const headers = readHeaderRow(sheetXml, readSharedStrings(sharedStringsXml));
  const expected = ['学号', '学生姓名', ...definition.fields.map(([, label]) => label), '填报人'];
  if (headers.length !== expected.length || expected.some((header, i) => headers[i] !== header)) {
    throw new Error(`原模板“${definition.template}”表头不匹配，已停止导出`);
  }

  const rows = records.filter((record) => record.type === type);
  if (rows.length) {
    const bodyRows = rows.map((record, index) => {
      const rowNumber = index + 2;
      const demoStudent = students instanceof Map ? students.get(record.ownerSubject) : students;
      if (!demoStudent?.studentNo || !demoStudent.displayName) throw new Error('找不到授权记录对应的学生');
      const values = [demoStudent.studentNo, demoStudent.displayName];
      for (const [key] of definition.fields) values.push(record.fields[key] ?? '');
      values.push(demoStudent.displayName);
      const cells = values.map((value, columnIndex) => inlineCell(`${cellColumn(columnIndex + 1)}${rowNumber}`, value)).join('');
      return `<row r="${rowNumber}" spans="1:${values.length}" ht="24" customHeight="1">${cells}</row>`;
    }).join('');
    // 使用函数替换，保留正文中的 $&、$$ 等字符串。
    sheetXml = sheetXml.replace('</sheetData>', () => `${bodyRows}</sheetData>`);
    const lastRow = rows.length + 1;
    const lastColumn = cellColumn(expected.length);
    sheetXml = sheetXml.replace(/<dimension\b[^>]*ref="([A-Z]+\d+:)?([A-Z]+\d+)"[^>]*\/>/, `<dimension ref="A1:${lastColumn}${lastRow}"/>`);
  }
  archive[sheetPath] = strToU8(sheetXml);
  return Buffer.from(zipSync(archive, { level: 6 }));
}
