"""Automatically generated views of a source document."""
import hashlib
import json
import logging
import re
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import asr
import documents
import jobs
import publishing

LOGGER = logging.getLogger(__name__)
LABELS = {"zh": "中文", "en": "英文", "bilingual": "双语", "script": "讲稿", "notes": "笔记"}


def fingerprint(body):
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def source_is_chinese(body):
    han = len(re.findall(r"[\u3400-\u9fff]", body))
    other_words = len(re.findall(r"[^\W\d_\u3400-\u9fff]+", body))
    return han > other_words and not re.search(r"[\u3040-\u30ff\uac00-\ud7af]", body)


def status(db, doc, view=None):
    native = source_is_chinese(doc["body"])
    row = db.execute("SELECT state, result FROM document_versions WHERE id = ? AND source = ?",
                     (doc["id"], fingerprint(doc["body"]))).fetchone()
    if row:
        state, data = row
        result = json.loads(data)
    else:
        state, result = ("pending" if doc["body"].strip() else "empty"), {}
    versions = result.get("versions", {})
    response = {
        "state": state, "native": native, "ready": list(versions),
        "errors": result.get("errors", {}),
    }
    if view in versions:
        body = versions[view]
        if view in {"en", "bilingual"}:
            body = publishing.shorten_english(body, bilingual=view == "bilingual")
        response["body"] = body
    return response


def enqueue(db, doc, retry=False):
    current = status(db, doc)
    if current["state"] == "empty" or (
        current["state"] != "pending" and not (retry and current["state"] == "failed")
    ):
        return current
    try:
        asr.text_settings()
    except asr.ServiceError as exc:
        current.update(state="unavailable", errors={"worker": str(exc)})
        return current
    source = fingerprint(doc["body"])
    db.execute("""INSERT INTO document_versions(id, source, state, result) VALUES (?, ?, 'queued', '{}')
        ON CONFLICT(id) DO UPDATE SET source = excluded.source, state = excluded.state,
        result = CASE WHEN document_versions.source = excluded.source THEN document_versions.result ELSE '{}' END""",
        (doc["id"], source))
    return status(db, doc)


def recover():
    with closing(jobs.connection()) as db, db:
        db.execute("UPDATE document_versions SET state = 'queued' WHERE state = 'running'")


def claim():
    with jobs.transaction() as db:
        while True:
            row = db.execute("""SELECT id, source, result FROM document_versions
                WHERE state = 'queued' ORDER BY rowid LIMIT 1""").fetchone()
            if row is None:
                return None
            doc_id, source, result = row
            doc = documents.read(db, doc_id)
            if doc and fingerprint(doc["body"]) == source:
                db.execute("UPDATE document_versions SET state = 'running' WHERE id = ?", (doc_id,))
                return doc, source, json.loads(result).get("versions", {})
            db.execute("DELETE FROM document_versions WHERE id = ?", (doc_id,))


def parallel_text(body, native):
    english, chinese, bilingual = [], [], []
    instruction = (
        '逐段翻译。返回 JSON {"paragraphs":[{"en":"英文译文","zh":"简体中文译文"}]}。'
        "输入是原文段落组成的 JSON 数组。按原顺序逐一对应，每段返回一个对象，不能合并或遗漏。"
        "保留原文内容、数字、专名和 Markdown 格式。英语原文保留在 en 中。"
        "en 按句意切成便于阅读的短段，用空行分隔，尽量每段不超过 72 个字符。"
    )
    if native:
        instruction += "本稿已有中文原文，zh 可省略。"
    for block in documents.blocks(body, limit=2400):
        paragraphs = [part.strip() for part in re.split(r"\n+", block) if part.strip()]
        if not paragraphs:
            continue
        pairs = documents.structured(instruction, json.dumps(paragraphs, ensure_ascii=False), "paragraphs")
        if len(pairs) != len(paragraphs):
            raise asr.ServiceError("译文段落数与原稿不一致，请重试。")
        for original, pair in zip(paragraphs, pairs):
            en = pair.get("en") if isinstance(pair, dict) else None
            zh = original if native else (pair.get("zh") if isinstance(pair, dict) else None)
            if not all(isinstance(text, str) and text.strip() for text in (en, zh)):
                raise asr.ServiceError("模型未返回完整的中英文译文，请重试。")
            chinese.append(zh.strip())
            english.append(en.strip())
            english_quote = "\n".join(f"> {line}" for line in en.strip().splitlines())
            bilingual.extend((zh.strip(), english_quote))
    return {
        "zh": body if native else "\n\n".join(chinese),
        "en": "\n\n".join(english),
        "bilingual": "\n\n".join(bilingual),
    }


def generate(doc, source, completed):
    body = doc["body"]
    native = source_is_chinese(body)
    if native:
        completed["zh"] = body
    errors = {}
    operations = {}
    with ThreadPoolExecutor(max_workers=3) as pool:
        if not all(view in completed for view in ("zh", "en", "bilingual")):
            operations["bilingual"] = pool.submit(parallel_text, body, native)
        for view in ("script", "notes"):
            if view not in completed:
                operations[view] = pool.submit(documents.render, body, view)
        for view, future in operations.items():
            try:
                result = future.result()
                completed.update(result if view == "bilingual" else {view: result})
            except asr.ServiceError as exc:
                errors[view] = f"{LABELS[view]}生成失败。{exc}"
            except Exception:
                LOGGER.exception("Document %s could not generate %s", doc["id"], view)
                errors[view] = f"{LABELS[view]}生成异常，请重试。"
    save_result(doc["id"], source, completed, errors)


def save_result(doc_id, source, completed, errors):
    with closing(jobs.connection()) as db, db:
        db.execute("""UPDATE document_versions SET state = ?, result = ?
            WHERE id = ? AND source = ? AND state = 'running'""",
            ("failed" if errors else "ready", json.dumps({"versions": completed, "errors": errors}, ensure_ascii=False),
             doc_id, source))
