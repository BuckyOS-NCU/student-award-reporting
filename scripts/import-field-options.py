"""按老师提供的《限制性字段》三张表更新选项目录。仅在换表时需要 openpyxl。"""
import json
import sys
from pathlib import Path

from openpyxl import load_workbook

root = Path(__file__).resolve().parents[1]
source = Path(sys.argv[1]) if len(sys.argv) > 1 else root / "资料/字段规范/限制性字段.xlsx"
book = load_workbook(source, read_only=True)
sheet = book["学科竞赛填报限制内容"]


def text(value):
    if not isinstance(value, str) or not value.strip() or value != value.strip() or len(value) > 2000:
        raise ValueError(f"选项为空、前后有空白或格式异常，请先核对原表 {value!r}")
    return value


def choices(rows):
    raw = [row[0].value for row in rows]
    while raw and raw[-1] is None:
        raw.pop()
    values = [text(value) for value in raw]
    if not values or len(set(values)) != len(values):
        raise ValueError(f"选项缺失或重复 {values}")
    return values


if (sheet["B1"].value, sheet["C1"].value, sheet["E2"].value, sheet["E6"].value) != (
        "竞赛类型", "竞赛名称（提交必填）", "获奖类别", "获奖等级"):
    raise ValueError("字段表结构有变，请核对列和行号")

competitions = {}
for index, (number, group, name) in enumerate(
        sheet.iter_rows(min_row=2, max_col=3, values_only=True), 1):
    names = competitions.setdefault(text(group), [])
    if number != index or text(name) in names:
        raise ValueError(f"序号不连续或同类赛事重复，请检查第 {index + 1} 行")
    names.append(name)

if not competitions:
    raise ValueError("赛事为空，请核对原表")

if "其他" in competitions:
    raise ValueError("“其他”是系统提供的手填竞赛类型，请从 Excel 赛事目录移除同名分组")

options = {
    "competitions": competitions,
    "competition": {
        "awardCategory": choices(sheet["F2:F5"]),
        "awardLevel": choices(sheet.iter_rows(min_row=6, min_col=6, max_col=6)),
    },
    "sports": {
        "eventCategory": choices(sheet["F2:F5"]),
        "awardLevel": choices(sheet.iter_rows(min_row=6, min_col=6, max_col=6)),
    },
    "paper": {"indexing": choices(book["学术论文"].iter_rows(min_col=2, max_col=2))},
    "patent": {"category": choices(book["专利"].iter_rows(min_col=2, max_col=2))},
}
book.close()
output = root / "server/field-options.json"
output.write_text(json.dumps(options, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
print({k: len(v) for k, v in competitions.items()})
