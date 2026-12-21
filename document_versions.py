"""Automatically generated views of a source document."""
import hashlib
import json
import logging
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import closing

import asr
import documents
import jobs
import publishing

LOGGER = logging.getLogger(__name__)
LABELS = {"zh": "中文", "en": "英文", "bilingual": "双语", "script": "讲稿", "notes": "笔记"}


def fingerprint(body):
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def status(db, doc, view=None):
    origin = documents.source_view(doc)
    source = fingerprint(doc["body"])
    row = db.execute("SELECT state, result FROM document_versions WHERE id = ? AND source = ?",
                     (doc["id"], source)).fetchone()
    if row:
        state, data = row
        result = json.loads(data)
    else:
        state, result = ("pending" if doc["body"].strip() else "empty"), {}
    versions = result.get("versions", {})
    titles = dict(db.execute(
        "SELECT view, json_extract(data, '$.title') FROM document_version_edits WHERE id = ?", (doc["id"],)
    ))
    ready = set(versions) | titles.keys() | {origin}
    response = {
        "state": state, "native": origin == "zh", "source_view": origin,
        "ready": [key for key in LABELS if key in ready], "titles": titles, "errors": result.get("errors", {}),
    }
    if view == origin:
        response.update(body=source_body(doc), title=doc["title"], lake=doc.get("lake", ""),
                        revision=f"source:{doc['version']}")
    elif view in titles:
        edit = db.execute("SELECT data FROM document_version_edits WHERE id = ? AND view = ?",
                          (doc["id"], view)).fetchone()
        response.update(json.loads(edit[0]))
    elif view in versions:
        body = versions[view]
        if view == "en":
            body = publishing.shorten_english(body)
        response.update(body=body, title=doc["title"], revision=f"generated:{source}")
    return response


def source_body(doc):
    body = doc["body"]
    return publishing.shorten_english(body) if documents.source_view(doc) == "en" else body


def save_edit(db, doc_id, view, body, title, lake, revision):
    number = int(revision.removeprefix("edited:")) if revision.startswith("edited:") else 0
    data = {"body": body, "title": title, "lake": lake, "revision": f"edited:{number + 1}"}
    db.execute("""INSERT INTO document_version_edits(id, view, data) VALUES (?, ?, ?)
        ON CONFLICT(id, view) DO UPDATE SET data = excluded.data""",
        (doc_id, view, json.dumps(data, ensure_ascii=False)))
    return data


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


def aligned_translation(paragraphs, origin, instruction, prompts=None):
    pairs = documents.structured(instruction, json.dumps(paragraphs, ensure_ascii=False), "paragraphs")
    pairs = [pair if isinstance(pair, dict) else {} for pair in pairs]
    needed = [language for language in ("zh", "en") if origin != language]

    def present(text):
        return isinstance(text, str) and bool(text.strip())

    if len(pairs) == len(paragraphs) and all(present(pair.get(key)) for pair in pairs for key in needed):
        for original, pair in zip(paragraphs, pairs):
            yield tuple((original if origin == key else pair[key]).strip() for key in ("zh", "en"))
        return

    if len(paragraphs) > 1:
        # When the model merges or skips entries, retry smaller batches rather than guessing their alignment.
        middle = len(paragraphs) // 2
        yield from aligned_translation(paragraphs[:middle], origin, instruction, prompts)
        yield from aligned_translation(paragraphs[middle:], origin, instruction, prompts)
        return

    original = paragraphs[0]
    translations = {origin: original}
    for key in needed:
        chunks = [pair.get(key) for pair in pairs]
        # Multiple results for one input can only belong to that input.
        if chunks and all(present(chunk) for chunk in chunks):
            translations[key] = "\n\n".join(chunk.strip() for chunk in chunks)
        else:
            translations[key] = documents.translate(original, documents.LANGUAGES[key],
                                                   documents.LANGUAGES[origin], prompts)
    yield translations["zh"], translations["en"]


def translation_units(paragraph):
    """Translate short source phrases together so each has its own counterpart."""
    if re.search(r"[\x60*_\[\]|]|^(\s*#|>|- )|https?://", paragraph):
        yield paragraph
        return
    limit = 40 if re.search(r"[\u3400-\u9fff]", paragraph) else 84
    while len(paragraph) > limit:
        window = paragraph[:limit]
        end = max((match.end() for match in re.finditer(r"[。！？；]|[.!?;](?=\s)", window)), default=0)
        if not end:
            end = max((match.end() for match in re.finditer(r"[,，、：]|\s+", window)), default=0)
        if not end:
            end = limit
        yield paragraph[:end].strip()
        paragraph = paragraph[end:].lstrip()
    if paragraph:
        yield paragraph


def parallel_text(body, origin, prompts=None, proper_nouns=""):
    settings = documents.preferences()
    if prompts is None:
        prompts = settings.get("workflow_prompts", {})
    english, chinese, bilingual = [], [], []
    variables = {
        "source_language": documents.LANGUAGES.get(origin, "原文语言"),
        "target_language": documents.LANGUAGES["en"],
    }
    instruction = "\n\n".join((
        documents.translation_prompt("translation_bilingual", {
            **variables, "target_language": "英语和简体中文", "proper_nouns": proper_nouns,
        }, prompts),
        documents.translation_prompt("translation_english", {**variables, "proper_nouns": proper_nouns}, prompts),
    ))
    for block in documents.blocks(body, limit=2400):
        paragraphs = [unit for part in block.splitlines() for unit in translation_units(part.strip())]
        for offset in range(0, len(paragraphs), 8):
            batch = paragraphs[offset:offset + 8]
            for zh, en in aligned_translation(batch, origin, instruction, prompts):
                chinese.append(zh)
                english.append(en)
                bilingual.append(documents.format_bilingual_pair(
                    re.sub(r"\s*\n\s*", " ", zh), re.sub(r"\s*\n\s*", " ", en),
                    settings.get("workflow_templates", {})))
    return {
        "zh": body if origin == "zh" else "\n\n".join(chinese),
        "en": body if origin == "en" else "\n\n".join(english),
        "bilingual": "\n\n".join(bilingual),
    }


def generate(doc, source, completed):
    body = doc["body"]
    origin = documents.source_view(doc)
    with closing(jobs.connection()) as db:
        settings = documents.preferences(db)
        group = documents.decision_group(db, doc, settings)
        group_data = settings.get("groups", {}).get(group["name"], {})
    prompts = settings.get("workflow_prompts", {})
    proper_nouns = documents.translation_glossary(group_data)
    if origin in LABELS:
        completed[origin] = body
    errors = {}
    operations = {}
    with ThreadPoolExecutor(max_workers=3) as pool:
        if not all(view in completed for view in ("zh", "en", "bilingual")):
            operations[pool.submit(parallel_text, body, origin, prompts, proper_nouns)] = "bilingual"
        for view in ("script", "notes"):
            if view not in completed:
                operations[pool.submit(documents.render, body, view)] = view
        for future in as_completed(operations):
            view = operations[future]
            try:
                result = future.result()
                completed.update(result if view == "bilingual" else {view: result})
            except asr.ServiceError as exc:
                errors[view] = f"{LABELS[view]}生成失败。{exc}"
            except Exception:
                LOGGER.exception("Document %s could not generate %s", doc["id"], view)
                errors[view] = f"{LABELS[view]}生成异常，请重试。"
            # Persist partial results so polling clients see per-view progress.
            save_progress(doc["id"], source, completed, errors)
    save_result(doc["id"], source, completed, errors)


def save_progress(doc_id, source, completed, errors):
    with closing(jobs.connection()) as db, db:
        db.execute("""UPDATE document_versions SET result = ?
            WHERE id = ? AND source = ? AND state = 'running'""",
            (json.dumps({"versions": completed, "errors": errors}, ensure_ascii=False), doc_id, source))


def save_result(doc_id, source, completed, errors):
    with closing(jobs.connection()) as db, db:
        db.execute("""UPDATE document_versions SET state = ?, result = ?
            WHERE id = ? AND source = ? AND state = 'running'""",
            ("failed" if errors else "ready", json.dumps({"versions": completed, "errors": errors}, ensure_ascii=False),
             doc_id, source))
