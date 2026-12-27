"""Persisted narration tracks and best-effort sentence alignment."""
import json
import math
import re
import shutil
import uuid
from contextlib import closing
from difflib import SequenceMatcher

import asr
import document_versions
import documents
import jobs
import media
import object_storage as storage
import publishing
import tenancy


def folder(doc_id):
    return tenancy.org_root(tenancy.current_org()) / "reading-audio" / doc_id


def read(db, doc_id):
    row = db.execute("SELECT data FROM document_reading WHERE doc_id = ?", (doc_id,)).fetchone()
    return json.loads(row[0]) if row else None


def save(db, doc_id, data):
    db.execute("""INSERT INTO document_reading(doc_id, data) VALUES (?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET data = excluded.data""",
        (doc_id, json.dumps(data, ensure_ascii=False)))


def units(body):
    parser = publishing.PlainText()
    parser.feed(publishing.render_markup(body))
    plain = "".join(parser.parts)
    result = []
    for paragraph, block in enumerate(re.split(r"\n+", plain)):
        block = " ".join(block.split())
        if not block:
            continue
        parts = re.split(r"(?<=[。！？!?])\s*|(?<=\.)\s+(?=[A-Z\"“‘])", block)
        for part in parts:
            if part.strip():
                result.append({"text": part.strip(), "paragraph": paragraph})
    return result


def normalize(text):
    return re.sub(r"[^\w\u3400-\u9fff]+", "", text.casefold())


def similarity(a, b):
    return SequenceMatcher(None, normalize(a), normalize(b), autojunk=False).ratio()


def translate_for_matching(segments):
    translated = []
    for start in range(0, len(segments), 24):
        batch = [item["text"] for item in segments[start:start + 24]]
        try:
            values = documents.structured(
                '逐项翻译为简体中文，保留语义和顺序；返回 JSON {"translations":["..."]}，数组长度必须与输入相同。',
                json.dumps(batch, ensure_ascii=False), "translations")
            if len(values) != len(batch) or any(not isinstance(value, str) for value in values):
                raise ValueError
            translated.extend(values)
        except (asr.ServiceError, ValueError):
            translated.extend([""] * len(batch))
    return translated


def align(segments, body, old=None):
    target = units(body)
    links = [None] * len(segments)
    if not target:
        return {"units": target, "links": links, "manual": old.get("manual", {}) if old else {}}
    han_indices = [i for i, item in enumerate(target) if re.search(r"[\u3400-\u9fff]", item["text"])]
    latin_indices = [i for i, item in enumerate(target) if re.search(r"[A-Za-z]{3}", item["text"])
                     and i not in han_indices]
    chinese = bool(han_indices) and not latin_indices
    bilingual = bool(han_indices and latin_indices)
    english_audio = sum(bool(re.search(r"[A-Za-z]{3}", item["text"])) for item in segments) > len(segments) / 2
    translations = translate_for_matching(segments) if (chinese or bilingual) and english_audio else [""] * len(segments)

    def match(candidates, use_translation=False):
        result = [None] * len(segments)
        cursor = 0
        for index, segment in enumerate(segments):
            source = translations[index] if use_translation else segment["text"]
            if not normalize(source):
                continue
            best = (-1, 0.0)
            for position in range(cursor, min(len(candidates), cursor + 45)):
                candidate = candidates[position]
                score = similarity(source, target[candidate]["text"])
                if score > best[1]:
                    best = (position, score)
            if best[1] >= (0.43 if use_translation else 0.48):
                result[index] = candidates[best[0]]
                cursor = best[0] + 1
        return result

    if bilingual and english_audio:
        links = match(latin_indices)
        dual_links = match(han_indices, True)
    else:
        links = match(list(range(len(target))), chinese and english_audio)
        dual_links = None
    manual = old.get("manual", {}) if old else {}
    retained = {}
    for key, item in manual.items():
        dual = key.startswith("zh:") and dual_links is not None
        number = key[3:] if dual else key
        if not number.isdecimal() or int(number) >= len(segments):
            continue
        destination = dual_links if dual else links
        quote = item.get("quote", "")
        candidates = [(i, similarity(quote, unit["text"])) for i, unit in enumerate(target)]
        matches = sorted(candidates, key=lambda pair: pair[1], reverse=True)
        if matches and matches[0][1] >= 0.78 and (len(matches) == 1 or matches[0][1] > matches[1][1] + 0.08):
            destination[int(number)] = matches[0][0]
            retained[key] = {"quote": target[matches[0][0]]["text"], "unit": matches[0][0]}
        else:
            retained[key] = {**item, "stale": True}
            destination[int(number)] = None
    result = {"units": target, "links": links, "manual": retained}
    if dual_links is not None:
        result["dual_links"] = dual_links
    return result


def status(db, doc, view):
    data = read(db, doc["id"])
    if not data:
        return None
    entry = document_versions.status(db, doc, view)
    if "body" in entry and data.get("segments") is not None:
        fingerprint = document_versions.fingerprint(entry["body"])
        if data.get("views", {}).get(view, {}).get("fingerprint") != fingerprint and data["state"] not in {"queued", "running"}:
            data["state"] = "queued"
            save(db, doc["id"], data)
    result = {key: data.get(key) for key in ("name", "duration", "state", "error", "generation", "progress")}
    result["file"] = f"/api/documents/{doc['id']}/reading-audio/file"
    result["segments"] = data.get("segments", [])
    result["alignment"] = data.get("views", {}).get(view)
    return result


def reserve(db, doc_id, name, asset, duration):
    old = read(db, doc_id)
    data = {"name": name, "asset": asset, "duration": duration, "generation": uuid.uuid4().hex,
            "state": "queued", "error": "", "segments": None, "views": {}, "progress": {"done": 0, "total": 0}}
    save(db, doc_id, data)
    return old, data


def claim():
    with jobs.transaction() as db:
        row = db.execute("SELECT doc_id, data FROM document_reading WHERE json_extract(data, '$.state') = 'queued' LIMIT 1").fetchone()
        if not row:
            return None
        doc_id, raw = row
        data = json.loads(raw)
        if documents.read(db, doc_id) is None:
            db.execute("DELETE FROM document_reading WHERE doc_id = ?", (doc_id,))
            return None
        data["state"] = "running"
        save(db, doc_id, data)
        return doc_id, data


def recover():
    with jobs.transaction() as db:
        db.execute("""UPDATE document_reading SET data = json_set(data, '$.state', 'queued')
            WHERE json_extract(data, '$.state') = 'running'""")


def timed_sentences(sentence, offset, duration):
    words = sentence.get("words") or []
    if words:
        groups, group = [], []
        for word in words:
            if not isinstance(word.get("text"), str):
                continue
            group.append(word)
            if re.search(r"[.!?。！？]", word.get("punctuation", "")):
                groups.append(group)
                group = []
        if group:
            groups.append(group)
        for group in groups:
            first, last = group[0], group[-1]
            parts = []
            for item in group:
                word = item["text"]
                if parts and re.search(r"[A-Za-z0-9]$", parts[-1]) and re.match(r"[A-Za-z0-9]", word):
                    parts.append(" ")
                parts.append(word + item.get("punctuation", ""))
            text = "".join(parts).strip()
            if text:
                yield {"text": text, "start": max(0, offset + first.get("begin_time", 0) / 1000),
                       "end": min(duration, offset + last.get("end_time", 0) / 1000)}
        return
    text = sentence.get("text", "").strip()
    if text:
        begin = offset + sentence.get("begin_time", 0) / 1000
        finish = sentence.get("end_time")
        finish = offset + finish / 1000 if finish is not None else duration
        yield {"text": text, "start": max(0, begin), "end": min(duration, max(begin, finish))}


def process(doc_id, data):
    import worker
    asset = folder(doc_id) / data["asset"]
    source = storage.materialize(asset)
    segments = data.get("segments")
    if segments is None:
        duration = data["duration"]
        count = max(1, math.ceil(duration / 235))
        segments = []
        temp = folder(doc_id) / "segments"
        temp.mkdir(parents=True, exist_ok=True)
        try:
            for index in range(count):
                start = duration * index / count
                end = duration * (index + 1) / count
                part = temp / f"{index:04d}.mp3"
                input_format = ["-f", "mov"] if source.suffix.lower() == ".qta" else []
                length_flags = ["-af", "apad", "-t", "61"] if duration < 60 else ["-t", str(end - start)]
                media.run_ffmpeg(["-ss", str(start), *input_format, "-i", str(source), *length_flags,
                                  "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000",
                                  "-c:a", "libmp3lame", "-b:a", "48k", str(part)],
                                 "无法提取领读音频。")
                worker.reserve_recognition()
                for sentence in asr.recognize_timed_file(part):
                    segments.extend(item for item in timed_sentences(sentence, start, duration)
                                    if item["start"] < duration and item["end"] > item["start"])
                with jobs.transaction() as db:
                    current = read(db, doc_id)
                    if not current or current["generation"] != data["generation"]:
                        return
                    current["progress"] = {"done": index + 1, "total": count}
                    save(db, doc_id, current)
        finally:
            shutil.rmtree(temp, ignore_errors=True)
        data["segments"] = segments
        with jobs.transaction() as db:
            current = read(db, doc_id)
            if not current or current["generation"] != data["generation"]:
                return
            current["segments"] = segments
            current["progress"] = {"done": count, "total": count}
            save(db, doc_id, current)
    with jobs.transaction() as db:
        current = read(db, doc_id)
        doc = documents.read(db, doc_id)
        if not current or not doc or current["generation"] != data["generation"]:
            return
        views = current.get("views", {})
    for view in dict.fromkeys((documents.source_view(doc), *document_versions.LABELS)):
        with closing(jobs.connection()) as db:
            entry = document_versions.status(db, doc, view)
        if "body" not in entry:
            continue
        fingerprint = document_versions.fingerprint(entry["body"])
        if views.get(view, {}).get("fingerprint") == fingerprint:
            continue
        mapped = align(segments, entry["body"], views.get(view))
        mapped["fingerprint"] = fingerprint
        views[view] = mapped
    with jobs.transaction() as db:
        current = read(db, doc_id)
        if current and current["generation"] == data["generation"]:
            current.update(state="ready", error="", views=views)
            save(db, doc_id, current)


def fail(doc_id, generation, error):
    with jobs.transaction() as db:
        data = read(db, doc_id)
        if data and data["generation"] == generation:
            data.update(state="failed", error=error)
            save(db, doc_id, data)
