"""静态调用契约检查：类方法首参不是 self，却缺 @staticmethod / @classmethod。

为什么需要：Python 3 下这种写法只在「真正被调用」时才炸（实例调用会多传一个
self → TypeError），py_compile、单元测试、HTTP smoke 都可能全绿，线上却 500。
2026-12-02 就是这样漏掉了 `RecordStore._clue_from_row`，线索库接口整片 500。

用法: python scripts/check_static_calls.py [文件或目录 ...]
退出码: 0 = 干净, 1 = 有命中
"""
import ast
import os
import sys

ROOTS = [
    os.path.join("packages", "bcp", "bcp-data-service", "assets", "engine"),
    os.path.join("packages", "bcp", "bcp-data-service", "assets", "bridge"),
]
SKIP_DIRS = {"__pycache__", "vendor", "node_modules", ".git"}


def iter_py(paths):
    for p in paths:
        if os.path.isfile(p):
            yield p
            continue
        for root, dirs, files in os.walk(p):
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
            for f in files:
                if f.endswith(".py"):
                    yield os.path.join(root, f)


def check(path):
    try:
        tree = ast.parse(open(path, encoding="utf-8", errors="replace").read(), path)
    except SyntaxError as exc:
        return [(path, f"<syntax>", exc.lineno or 0, str(exc))]
    hits = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.ClassDef):
            continue
        for fn in node.body:
            if not isinstance(fn, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            decos = {getattr(d, "id", getattr(d, "attr", "")) for d in fn.decorator_list}
            if decos & {"staticmethod", "classmethod", "property", "cached_property"}:
                continue
            args = [a.arg for a in fn.args.posonlyargs + fn.args.args]
            if not args or args[0] != "self":
                hits.append((path, f"{node.name}.{fn.name}", fn.lineno, f"args={args}"))
    return hits


def main(argv):
    base = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))
    targets = argv[1:] or [os.path.join(base, r) for r in ROOTS]
    hits = []
    n = 0
    for path in iter_py(targets):
        n += 1
        hits.extend(check(path))
    for path, name, line, detail in hits:
        try:
            shown = os.path.relpath(path, base)
        except ValueError:      # 跨盘符（临时文件在 C:、部署在 D:）
            shown = path
        print(f"HIT {shown}:{line}  {name}  {detail}")
    print(f"checked {n} files, hits {len(hits)}")
    return 1 if hits else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
