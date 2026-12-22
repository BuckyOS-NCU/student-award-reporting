import fieldOptions from './field-options.json' with { type: 'json' };

export { fieldOptions };

export const otherCompetitionType = '其他';

// Keep the first field as the title and all fields in the original Excel column order.
export const achievementTypes = {
  competition: {
    title: '竞赛奖励',
    template: '表8-4-省级及以上各类竞赛奖励.xlsx',
    fields: [
      ['competitionName', '竞赛名称'],
      ['awardTime', '获奖时间'],
      ['awardCategory', '获奖类别'],
      ['awardLevel', '获奖等级'],
      ['competitionType', '竞赛类型'],
      ['notes', '说明']
    ]
  },
  sports: {
    title: '体育艺术比赛奖励',
    template: '体育艺术比赛奖励.xlsx',
    fields: [
      ['eventName', '比赛名称'],
      ['eventCategory', '赛事类别'],
      ['awardLevel', '获奖等级'],
      ['awardTime', '获奖时间'],
      ['organizer', '主办单位'],
      ['studentRank', '学生排名'],
      ['notes', '说明']
    ]
  },
  paper: {
    title: '学术论文',
    template: '表8-7-学生发表学术论文.xlsx',
    fields: [
      ['paperName', '论文名称'],
      ['journal', '发表期刊'],
      ['publishTime', '发表时间'],
      ['indexing', '收录情况']
    ]
  },
  patent: {
    title: '专利/著作权授权',
    template: '表8-9-学生专利著作权授权.xlsx',
    fields: [
      ['name', '名称'],
      ['category', '类别'],
      ['authorizationNo', '授权号'],
      ['approvalTime', '获批时间'],
      ['firstInventor', '是否第一发明人']
    ]
  }
};

export function cleanFields(type, input) {
  if (typeof type !== 'string' || !Object.hasOwn(achievementTypes, type) ||
      !input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('成果类型或表单内容无效');
  }
  const definition = achievementTypes[type];
  const fields = {};
  for (const [key, label] of definition.fields) {
    const value = Object.hasOwn(input, key) ? input[key] : '';
    if (typeof value !== 'string') throw new Error(`“${label}”必须是文本`);
    if (value.length > 2000) throw new Error(`“${label}”不能超过 2000 个字符`);
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/u.test(value)) {
      throw new Error(`“${label}”包含无法导出的字符`);
    }
    fields[key] = value.trim();
  }
  if (Object.keys(input).some((key) => !Object.hasOwn(fields, key))) {
    throw new Error('表单中含有与成果类型不匹配的字段');
  }
  if (type === 'competition') {
    const { competitionType, competitionName } = fields;
    const groups = fieldOptions.competitions;
    if (competitionType && competitionType !== otherCompetitionType && !Object.hasOwn(groups, competitionType)) {
      throw new Error('请从列表中选择竞赛类型。');
    }
    if (competitionName && !competitionType) throw new Error('请先选择竞赛类型。');
    if (competitionName && competitionType !== otherCompetitionType && !groups[competitionType].includes(competitionName)) {
      throw new Error('请从所选竞赛类型下的列表中选择竞赛名称。');
    }
  }
  for (const [key, label] of definition.fields) {
    const choices = fieldOptions[type]?.[key];
    if (fields[key] && choices && !choices.includes(fields[key])) {
      throw new Error(`请从列表中选择${label}。`);
    }
  }
  return fields;
}
