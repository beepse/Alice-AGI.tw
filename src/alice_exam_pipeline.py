"""alice_exam_pipeline — photo-of-exam-question → answer.

Pipeline:
  1. VL OCR via vLLM Qwen2.5-VL (extract question text + identify subject)
  2. Cache lookup by question_hash. If hit → return cached answer (0 LLM cost).
  3. Route by subject:
       math    -> try SymPy parse (deterministic, ms)
       other   -> Qwen 3.6 35B via Ollama (text model)
  4. Cache + return.

Public API:
  ExamPipeline().answer_from_file(image_path) -> dict
"""

from __future__ import annotations
import base64, hashlib, json, re, sqlite3, time, urllib.error, urllib.request
from pathlib import Path
from typing import Optional

DB_PATH = Path.home() / ".openclaw" / "secretary.db"
VLLM_URL = "http://localhost:8001/v1/chat/completions"
OLLAMA_URL = "http://localhost:11434/api/chat"
VLLM_MODEL = "qwen2.5-vl-7b-instruct"
OLLAMA_MODEL = "qwen2.5:7b"

SUBJECT_PROMPT = (
    "你是台灣國中小考卷解題助手。看這張考卷照片，照下面格式回 JSON：\n"
    '{"subject":"math|chinese|english|science|social|other",'
    '"questions":[{"q":"題目原文","type":"choice|fill|essay|calc","choices":["A","B","C","D"]?}]}\n'
    "JSON 之外不要任何文字。"
)


def _ensure_schema():
    db = sqlite3.connect(str(DB_PATH))
    db.execute(
        """CREATE TABLE IF NOT EXISTS exam_qa_cache (
        question_hash TEXT PRIMARY KEY,
        subject TEXT,
        question TEXT,
        answer TEXT,
        engine TEXT,
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        hit_count INTEGER DEFAULT 0,
        last_hit_at INTEGER
    )"""
    )
    db.execute("CREATE INDEX IF NOT EXISTS idx_exam_subject ON exam_qa_cache(subject)")
    db.execute(
        """CREATE TABLE IF NOT EXISTS exam_image_cache (
        image_hash TEXT PRIMARY KEY,
        result_json TEXT NOT NULL,
        first_seen INTEGER NOT NULL DEFAULT (unixepoch()),
        hit_count INTEGER DEFAULT 0,
        last_hit_at INTEGER
    )"""
    )
    db.commit()
    db.close()


_ensure_schema()


def _post_json(url, body, timeout=120):
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


def vl_ocr(image_path: str) -> dict:
    """Call vLLM Qwen2.5-VL with the subject-detect prompt. Returns parsed JSON or {}."""
    p = Path(image_path)
    if not p.exists():
        return {"error": "image not found", "path": image_path}
    ext = p.suffix[1:].lower() or "jpeg"
    mime = "jpeg" if ext in ("jpg", "jpeg") else ext
    b64 = base64.b64encode(p.read_bytes()).decode()
    body = {
        "model": VLLM_MODEL,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "image_url", "image_url": {"url": f"data:image/{mime};base64,{b64}"}},
                    {"type": "text", "text": SUBJECT_PROMPT},
                ],
            }
        ],
        "max_tokens": 500,
        "temperature": 0.1,
    }
    try:
        resp = _post_json(VLLM_URL, body, timeout=120)
        text = resp["choices"][0]["message"]["content"].strip()
        # strip ```json ... ``` fencing if present
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.MULTILINE)
        return json.loads(text)
    except json.JSONDecodeError as e:
        return {"error": "vl response not json", "raw": text[:300] if 'text' in locals() else ""}
    except Exception as e:
        return {"error": f"vl call failed: {e}"}


def solve_math_sympy(expr: str) -> Optional[str]:
    """Try to solve math expression via SymPy. Returns None if expr too complex."""
    try:
        import sympy
        from sympy.parsing.sympy_parser import parse_expr
        e = expr.strip()
        # strip leading '1. ' '2.' style numbering
        e = re.sub(r'^[\d]+[\.、)]\s*', '', e)
        e = e.rstrip("=?。 ")
        if "=" in e and re.search(r"[a-zA-Z]", e):
            # Equation: solve for variable
            lhs, rhs = e.split("=", 1)
            eq = sympy.Eq(parse_expr(lhs), parse_expr(rhs))
            sym = list(eq.free_symbols)
            if not sym:
                return None
            sols = sympy.solve(eq, sym[0])
            return f"{sym[0]} = " + ", ".join(str(s) for s in sols)
        # Pure expression
        v = parse_expr(e)
        return str(sympy.simplify(v))
    except Exception:
        return None


def solve_text_ollama(subject: str, question: str) -> str:
    """Ask the local 35B model. Used for non-math subjects."""
    body = {
        "model": OLLAMA_MODEL,
        "messages": [
            {
                "role": "system",
                "content": (
                    f"你是台灣中小學{subject}解題助手。給簡短正確答案，用繁體中文。"
                    "如果是選擇題就直接回 A/B/C/D 加一行解釋。"
                ),
            },
            {"role": "user", "content": question},
        ],
        "stream": False,
        "options": {"temperature": 0.2},
    }
    try:
        resp = _post_json(OLLAMA_URL, body, timeout=60)
        return resp.get("message", {}).get("content", "").strip() or "(empty)"
    except Exception as e:
        return f"(ollama error: {e})"


class ExamPipeline:
    def answer_from_file(self, image_path: str) -> dict:
        t0 = time.time()
        # Step 0: image-bytes hash cache (skip VL entirely if same image)
        try:
            from pathlib import Path
            img_bytes = Path(image_path).read_bytes()
            img_hash = hashlib.sha256(img_bytes).hexdigest()[:24]
            cdb = sqlite3.connect(str(DB_PATH))
            row = cdb.execute(
                "SELECT result_json FROM exam_image_cache WHERE image_hash = ?",
                (img_hash,)
            ).fetchone()
            if row:
                cdb.execute(
                    "UPDATE exam_image_cache SET hit_count = hit_count + 1, last_hit_at = unixepoch() WHERE image_hash = ?",
                    (img_hash,)
                )
                cdb.commit()
                cdb.close()
                cached_result = json.loads(row[0])
                cached_result["dt_sec"] = round(time.time() - t0, 3)
                cached_result["image_cache_hit"] = True
                # mark all questions as from_cache for consistency
                for q in cached_result.get("questions", []):
                    q["from_cache"] = True
                return cached_result
            cdb.close()
        except Exception:
            img_hash = None
        # Step 1: VL OCR
        vl = vl_ocr(image_path)
        if "error" in vl:
            return {"ok": False, "stage": "vl", **vl, "dt_sec": round(time.time() - t0, 2)}
        subject = vl.get("subject", "other")
        questions = vl.get("questions", [])
        if not questions:
            return {"ok": False, "stage": "vl", "error": "no questions found", "raw": vl, "dt_sec": round(time.time() - t0, 2)}

        out_qs = []
        for q in questions:
            qtext = q.get("q", "")
            if not qtext:
                continue
            qhash = hashlib.sha256(qtext.encode("utf-8")).hexdigest()[:16]
            cached = self._cache_get(qhash)
            if cached:
                out_qs.append({**q, "answer": cached["answer"], "engine": cached["engine"], "from_cache": True})
                self._cache_bump(qhash)
                continue
            engine, ans = self._route(subject, q.get("type"), qtext)
            self._cache_put(qhash, subject, qtext, ans, engine)
            out_qs.append({**q, "answer": ans, "engine": engine, "from_cache": False})
        result = {
            "ok": True,
            "subject": subject,
            "questions": out_qs,
            "dt_sec": round(time.time() - t0, 2),
        }
        if img_hash:
            try:
                cdb = sqlite3.connect(str(DB_PATH))
                cdb.execute(
                    "INSERT OR REPLACE INTO exam_image_cache(image_hash, result_json) VALUES(?, ?)",
                    (img_hash, json.dumps(result, ensure_ascii=False))
                )
                cdb.commit()
                cdb.close()
            except Exception:
                pass
        return result

    def _route(self, subject: str, qtype: Optional[str], q: str):
        if subject == "math" or qtype == "calc" or re.search(r"[+\-*/=]|sin|cos|log", q):
            sym = solve_math_sympy(q)
            if sym is not None:
                return ("sympy", sym)
        return ("ollama-" + OLLAMA_MODEL, solve_text_ollama(subject, q))

    def _cache_get(self, qhash):
        db = sqlite3.connect(str(DB_PATH))
        row = db.execute(
            "SELECT subject, question, answer, engine FROM exam_qa_cache WHERE question_hash = ?",
            (qhash,),
        ).fetchone()
        db.close()
        if not row:
            return None
        return {"subject": row[0], "question": row[1], "answer": row[2], "engine": row[3]}

    def _cache_put(self, qhash, subject, question, answer, engine):
        db = sqlite3.connect(str(DB_PATH))
        db.execute(
            "INSERT OR REPLACE INTO exam_qa_cache(question_hash, subject, question, answer, engine) "
            "VALUES(?, ?, ?, ?, ?)",
            (qhash, subject, question, answer, engine),
        )
        db.commit()
        db.close()

    def _cache_bump(self, qhash):
        db = sqlite3.connect(str(DB_PATH))
        db.execute(
            "UPDATE exam_qa_cache SET hit_count = hit_count + 1, last_hit_at = unixepoch() "
            "WHERE question_hash = ?",
            (qhash,),
        )
        db.commit()
        db.close()


def format_line_reply(result: dict) -> str:
    if not result.get("ok"):
        return f"考卷分析失敗: {result.get('error', 'unknown')}"
    lines = [f"科目: {result.get('subject', '?')}  ({result['dt_sec']}s)"]
    for i, q in enumerate(result.get("questions", []), 1):
        cached = " (快取)" if q.get("from_cache") else f" [{q.get('engine','')}]"
        lines.append(f"\n第{i}題{cached}:")
        lines.append(q.get("q", "")[:200])
        lines.append(f"答案: {q.get('answer', '(無)')}")
    return "\n".join(lines)


if __name__ == "__main__":
    import sys
    if len(sys.argv) < 2:
        print("usage: alice_exam_pipeline.py <image_path>")
        sys.exit(1)
    p = ExamPipeline()
    r = p.answer_from_file(sys.argv[1])
    print(json.dumps(r, ensure_ascii=False, indent=2))
    print("\n--- LINE reply preview ---")
    print(format_line_reply(r))
