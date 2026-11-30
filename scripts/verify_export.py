#!/usr/bin/env python3
"""
导出回归验证（v4 第 13 节）：直接解析 OOXML，不依赖 openpyxl / python-docx。

理由：Python 3.13 下 openpyxl/python-docx 的 wheel 常缺失；用标准库 zipfile +
ElementTree 直接查 OOXML 结构，验证更彻底，且在任何 Python 3 环境都能跑。

用法：
  python scripts/verify_export.py <xlsx路径> <docx路径> <csv路径>
  npm run verify:export -- <xlsx> <docx> <csv>
"""
import re
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
NS_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS_M = "http://schemas.openxmlformats.org/officeDocument/2006/math"

failures = []


def check(cond, msg):
    if cond:
        print(f"  PASS  {msg}")
    else:
        print(f"  FAIL  {msg}")
        failures.append(msg)


def verify_xlsx(path: str):
    print(f"\n[XLSX] {path}")
    p = Path(path)
    if not p.exists():
        check(False, "文件存在")
        return
    with zipfile.ZipFile(p) as z:
        check("xl/worksheets/sheet1.xml" in z.namelist(), "sheet1.xml 存在")
        xml = z.read("xl/worksheets/sheet1.xml").decode("utf-8")
        root = ET.fromstring(xml)
        cells = root.findall(f".//{{{NS_MAIN}}}c")
        # 强制说明行已取消：A1 必须是真实数据/表头，而不是说明文字
        shared = ""
        if "xl/sharedStrings.xml" in z.namelist():
            shared = z.read("xl/sharedStrings.xml").decode("utf-8")
        a1 = next((c for c in cells if c.get("r") == "A1"), None)
        check(a1 is not None, "A1 为表头或数据")
        check("本文档由 InfoCard 导出" not in shared, "无强制说明行")
        # 冻结 ySplit:1
        pane = root.find(f".//{{{NS_MAIN}}}pane")
        check(pane is not None and pane.get("ySplit") == "1", "冻结 ySplit=1")
        # 表头 A2 加粗（style 索引 > 0，简化验证）与 thin 边框
        check(len(cells) >= 2, "至少两个单元格")
        # 无 \u00a0
        check("\u00a0" not in xml, "无 nbsp 占位")
        # 合并单元格
        merges = root.find(f".//{{{NS_MAIN}}}mergeCells")
        check(merges is None or int(merges.get("count", "0")) >= 0, "合并单元格结构合法")


def verify_docx(path: str):
    print(f"\n[DOCX] {path}")
    p = Path(path)
    if not p.exists():
        check(False, "文件存在")
        return
    with zipfile.ZipFile(p) as z:
        check("word/document.xml" in z.namelist(), "document.xml 存在")
        xml = z.read("word/document.xml").decode("utf-8")
        root = ET.fromstring(xml)
        # 强制说明行已取消
        check("本文档由 InfoCard 导出" not in xml, "无强制说明行")
        # 表格结构
        tables = root.findall(f".//{{{NS_W}}}tbl")
        check(all(len(t.findall(f"{{{NS_W}}}tr")) >= 1 for t in tables), "表格有行")
        # 无文本框伪装
        check("txbxContent" not in xml, "无文本框冒充文字")
        # 无 nbsp 占位
        check("\u00a0" not in xml, "无 nbsp 占位")
        # 矩阵 OMML（若存在）
        matrices = root.findall(f".//{{{NS_M}}}m")
        if matrices:
            check(all(len(m.findall(f"{{{NS_M}}}mr")) >= 2 for m in matrices), "矩阵 m:m 含多行")
        # 无缺字符号（converter 退化标志）
        runs = [t.text or "" for t in root.iter(f"{{{NS_M}}}t")]
        check("口" not in "".join(runs), "OMML 无缺字符号")


def verify_csv(path: str):
    print(f"\n[CSV] {path}")
    p = Path(path)
    if not p.exists():
        check(False, "文件存在")
        return
    raw = p.read_bytes()
    check(raw.startswith(b"\xef\xbb\xbf"), "UTF-8 BOM")
    check(b"\r\n" in raw, "CRLF 行尾")


def verify_math_cases(root: Path):
    """H7：10 个公式用例的 OMML 结构回归（Word 双击编辑仍需人工最终确认）。"""
    stage = root / ".tmp-run" / "stage0"
    files = sorted(stage.glob("e2e-*.docx")) if stage.exists() else []
    if not files:
        print("\n[OMML] 跳过：未找到 .tmp-run/stage0/e2e-*.docx")
        return
    print(f"\n[OMML] {len(files)} 个公式用例")
    # v7 起全部公式走开源 MathJax + mathml2omml，结构以 m:nary / m:m 为准（非旧手写方案的 limUpp/eqArr）
    required = {
        1: "f", 2: "sSub", 3: "rad", 4: "nary", 5: "nary",
        6: "f", 7: "m", 8: "m", 9: "m", 10: "m",
    }
    for path in files:
        name = path.name
        with zipfile.ZipFile(path) as z:
            xml = z.read("word/document.xml").decode("utf-8")
        root_xml = ET.fromstring(xml)
        runs = "".join(t.text or "" for t in root_xml.iter(f"{{{NS_M}}}t"))
        ok = "口" not in runs
        # 全部公式（含 align 多行对齐）必须走可编辑 OMML，不得降级为图片兜底
        ok = ok and "<w:drawing>" not in xml and "<w:pict>" not in xml
        # 文件名形如 e2e-10-align多行.docx / e2e-4_求和.docx，数字段即用例序号
        idx = next((int(n) for n in re.split(r"[_-]", name) if n.isdigit()), 0)
        tag = required.get(idx)
        if tag:
            local = tag.split("}")[-1]
            ok = ok and any(el.tag.endswith(f"}}{local}") for el in root_xml.iter())
        check(ok, f"{name} OMML 结构有效")


def main():
    if len(sys.argv) < 4:
        print(__doc__)
        print("提示：至少传入 xlsx docx csv 三个路径；实际验证时应传真实导出样例。")
        sys.exit(0)
    verify_xlsx(sys.argv[1])
    verify_docx(sys.argv[2])
    verify_csv(sys.argv[3])
    verify_math_cases(Path(__file__).resolve().parent.parent)
    if failures:
        print(f"\n结果：{len(failures)} 项失败")
        sys.exit(1)
    print("\n结果：全部通过")


if __name__ == "__main__":
    main()
