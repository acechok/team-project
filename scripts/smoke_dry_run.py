# -*- coding: utf-8 -*-
"""clue dry_run 冒烟（与 verify.ps1 内嵌逻辑一致）：登录态由 cookie jar 提供。"""
import json
import os
import sqlite3
import urllib.request
import http.cookiejar

BASE = "http://127.0.0.1:3082"
DB = r"D:/ds111/bcp-deploy/bcp-forensics-suite/data/workspace/task_69d30ba3.db"
CJ = os.environ.get("BCP_CJ", r"C:/Users/wa/AppData/Local/Temp/bcp_cj_smoke.txt")

conn = sqlite3.connect(DB)
rid, cv = conn.execute("SELECT id, col_values FROM records LIMIT 1").fetchone()
before = conn.execute("SELECT COUNT(*) FROM clues").fetchone()[0]
conn.close()
vals = json.loads(cv)
ev = next((v for v in vals.values() if isinstance(v, str) and len(v) >= 12),
          "smoke default text")

jar = http.cookiejar.MozillaCookieJar(CJ)
jar.load(ignore_discard=True, ignore_expires=True)
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))

body = json.dumps({"type": "suspicion", "evidence": ev, "confidence": "pending",
                   "record_ids": [rid], "who": "smoke", "what": "verify pipeline",
                   "violation": "none", "dry_run": True},
                  ensure_ascii=False).encode("utf-8")
req = urllib.request.Request(BASE + "/bcp/api/clue?task=69d30ba3", data=body,
                             headers={"content-type": "application/json"}, method="POST")
try:
    r2 = json.loads(opener.open(req, timeout=90).read())
except urllib.error.HTTPError as e:
    print("clue HTTP %d: %s" % (e.code, e.read().decode("utf-8", "replace")[:300]))
    raise SystemExit(1)

conn = sqlite3.connect(DB)
after = conn.execute("SELECT COUNT(*) FROM clues").fetchone()[0]
conn.close()
ok = bool(r2.get("ok")) and (before == after)
print("SMOKE %s ok=%s blocking=%d clues=%d->%d" %
      ("PASS" if ok else "FAIL", r2.get("ok"),
       len(r2.get("blocking_issues") or []), before, after))
raise SystemExit(0 if ok else 1)
