"""Process one persisted transcription batch at a time."""
import fcntl
import logging
import os
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory

import asr
import documents
import document_versions
import reading_audio
import jobs
import object_storage as storage
import media
import tenancy

LOGGER = logging.getLogger(__name__)


def atomic_text(path, content):
    temporary = path.with_suffix(".writing")
    temporary.write_text(content, encoding="utf-8")
    temporary.replace(path)
    if len(path.parent.name) == 32:
        storage.put(path)


def prepare_source(job, index):
    index = job["items"][index].get("copy_of", index)
    item = job["items"][index]
    root = jobs.directory(job["id"])
    source = storage.materialize(jobs.source_path(job["id"], index))
    if item["kind"] == "link" and not source.exists():
        reserved = sum(entry.get("size", 0) for entry in job["items"] if "copy_of" not in entry)
        remaining = jobs.JOB_LIMIT - reserved
        if remaining <= 0:
            raise asr.ServiceError("本批媒体已达到总大小限制。")
        job["message"] = f"正在下载 {item['name']}"
        jobs.save(job)
        media.download(item["url"], source, min(jobs.FILE_LIMIT, remaining))
        storage.put(source, verify=True)
    if item["kind"] == "link":
        item["size"] = source.stat().st_size
    return root, source


# 切片并行识别：并发上限可调；请求启动间隔匹配模型 QPM（qwen-audio-3.0-asr-flash 默认 10 次/分钟）。
ASR_CONCURRENCY = max(1, int(os.getenv("ASR_CONCURRENCY", "4")))
RECOGNIZE_INTERVAL = float(os.getenv("ASR_RECOGNIZE_INTERVAL", "6"))
_recognize_gate = threading.Lock()
_recognize_last = 0.0


def recognize_part(part):
    reserve_recognition()
    try:
        text = asr.recognize_file(part)
    except asr.ProviderError as exc:
        if exc.status != 400:
            raise
        LOGGER.info("Primary ASR rejected segment %s; trying the fallback model", part.name)
        text = asr.recognize_file_fallback(part)
    return text if has_usable_text(text) else ""


def reserve_recognition():
    global _recognize_last
    with _recognize_gate:
        delay = _recognize_last + RECOGNIZE_INTERVAL - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        _recognize_last = time.monotonic()


def has_usable_text(text):
    return isinstance(text, str) and any(character.isalnum() for character in text)


def recognize_parts(job, parts, cache, label, item=None):
    checkpoints = cache / str(media.SEGMENT_SECONDS)
    checkpoints.mkdir(parents=True, exist_ok=True)
    total = len(parts)
    done = 0
    progress = threading.Lock()
    org = tenancy.active_org()

    def recognize(part):
        nonlocal done
        # 子线程不继承 contextvar：显式带入组织上下文，保证落盘/对象存储路由正确。
        with tenancy.context(org):
            checkpoint = checkpoints / f"{part.stem}.txt"
            if not checkpoint.exists():
                atomic_text(checkpoint, recognize_part(part))
            part.unlink()
            text = checkpoint.read_text(encoding="utf-8")
            with progress:
                done += 1
                if item is not None:
                    item.update(part=done, parts=total)
                job["message"] = f"正在识别 · {label}（{done}/{total} 段）"
                jobs.save(job)
            return text

    with ThreadPoolExecutor(max_workers=min(ASR_CONCURRENCY, total)) as pool:
        futures = [pool.submit(recognize, part) for part in parts]
        try:
            texts = [future.result() for future in futures]
        except BaseException:
            # 首个失败即取消未开始的切片；已完成的检查点保留供重试复用。
            for future in futures:
                future.cancel()
            raise
        return "\n".join(value for value in texts if has_usable_text(value))


def source_text(job, index):
    item = job["items"][index]
    root, source = prepare_source(job, index)
    transcript = storage.materialize(root / f"transcript-{index}.txt")
    cache = root / f"segments-{index}"
    if transcript.exists():
        return transcript.read_text(encoding="utf-8")
    job["message"] = f"正在提取音轨 · {item['name']}"
    jobs.save(job)
    with TemporaryDirectory(prefix="audio-", dir=root) as temporary:
        parts = media.segments(source, Path(temporary), item.get("clip"))
        text = recognize_parts(job, parts, cache, item["name"], item)
    atomic_text(transcript, text)
    shutil.rmtree(cache, ignore_errors=True)
    return text


def merged_text(job, index, group):
    root = jobs.directory(job["id"])
    transcript = storage.materialize(root / f"raw-{index}.txt")
    if transcript.is_file():
        return transcript.read_text(encoding="utf-8")
    sources = []
    for member in group["indices"]:
        item = job["items"][member]
        try:
            _, source = prepare_source(job, member)
        except asr.ServiceError as exc:
            item.update(state="failed", error=str(exc))
            raise
        sources.append((item, source))
    job["message"] = f"正在合并音轨 · {group['name']}"
    jobs.save(job)
    cache = root / f"merged-cache-{index}"
    with TemporaryDirectory(prefix="audio-", dir=root) as temporary:
        folder = Path(temporary)
        extracted = []
        for number, (item, source) in enumerate(sources):
            subfolder = folder / f"source-{number}"
            subfolder.mkdir()
            try:
                extracted.extend(media.segments(source, subfolder, item.get("clip")))
            except asr.ServiceError as exc:
                item.update(state="failed", error=str(exc))
                raise
        parts = media.merge_segments(folder, extracted)
        text = recognize_parts(job, parts, cache, group["name"], group)
    atomic_text(transcript, text)
    shutil.rmtree(cache, ignore_errors=True)
    return text


def process(job):
    root = jobs.directory(job["id"])
    for path in root.glob("audio-*"):
        if path.is_dir():
            shutil.rmtree(path)
    merged_members = {member for group in job["groups"] if group.get("merge_media") for member in group["indices"]}
    for index, item in enumerate(job["items"]):
        if item["state"] == "done" or index in merged_members:
            continue
        item.update(state="running", error=None)
        try:
            source_text(job, index)
            item["state"] = "done"
        except asr.ServiceError as exc:
            item.update(state="failed", error=str(exc))
        jobs.save(job)

    for index, group in enumerate(job["groups"]):
        if group["state"] == "done":
            continue
        members = group["indices"]
        is_merged = group.get("merge_media")
        if not is_merged and any(job["items"][member]["state"] != "done" for member in members):
            group.update(state="failed", error="组内有媒体未完成转录。")
            jobs.save(job)
            continue
        group.update(state="running", error=None)
        job["message"] = f"正在生成 · {group['name']}"
        jobs.save(job)
        try:
            if is_merged:
                for member in members:
                    job["items"][member].update(state="running", error=None)
                raw = merged_text(job, index, group)
                for member in members:
                    job["items"][member]["state"] = "done"
            else:
                sections = []
                for member in members:
                    transcript = (root / f"transcript-{member}.txt").read_text(encoding="utf-8")
                    if len(members) > 1:
                        name = job["items"][member]["name"]
                        sections.append(f"【{name}】\n{transcript or '（未识别到语音）'}")
                    else:
                        sections.append(transcript)
                raw = "\n\n".join(sections)
                atomic_text(root / f"raw-{index}.txt", raw)
            original = documents.render(raw, job["options"]["mode"])
            language = job["options"]["language"]
            result = original
            if language and raw.strip():
                prompt = f"将素材完整翻译成{language}，保持格式、段落顺序及数字。"
                translated = "\n\n".join(asr.edit_text(prompt, block) for block in documents.text_blocks(original))
                result = f"原文\n\n{original}\n\n译文（{language}）\n\n{translated}"
            atomic_text(root / f"output-{index}.txt", result + "\n")
            group["chars"] = sum(not character.isspace() for character in result)
            with jobs.transaction() as db:
                doc_id = f"{job['id']}-{index}"
                doc = documents.read(db, doc_id)
                if doc is None:
                    doc = documents.create(db, Path(group["name"]).stem, raw, doc_id, job["id"])
                doc["saved"] = True
                documents.save(db, doc)
                document_versions.enqueue(db, doc)
            group["state"] = "done"
        except asr.ServiceError as exc:
            group.update(state="failed", error=str(exc))
            if is_merged:
                for member in members:
                    item = job["items"][member]
                    if item["state"] == "running":
                        item.update(state="failed", error="合并转录未完成。")
        jobs.save(job)

    complete = sum(group["state"] == "done" for group in job["groups"])
    if complete == len(job["groups"]):
        job.update(state="done", message="转录完成")
    elif complete:
        job.update(state="partial", message="部分输出已完成")
    else:
        job.update(state="failed", message="转录未完成")
    jobs.save(job)
    if job["state"] == "done":
        for index in range(len(job["items"])):
            storage.delete(root / f"transcript-{index}.txt")
    # Media is a disposable processing cache once its verified S3 object exists.
    if storage.enabled():
        for index in range(len(job["items"])):
            source = jobs.source_path(job["id"], index)
            if storage.record(source):
                source.unlink(missing_ok=True)


def process_next():
    """Consume one task from the current organization's queues; True if work was done."""
    doc = documents.claim()
    if doc is not None:
        try:
            documents.process(doc)
            if doc["last_operation"] == "review":
                with jobs.transaction() as db:
                    document_versions.enqueue(db, documents.read(db, doc["id"]))
        except Exception:
            LOGGER.exception("Document %s failed", doc["id"])
            with jobs.transaction() as db:
                doc.update(state="idle", errors={
                    "worker": f"后台处理异常。请查看 worker 日志，文档 ID {doc['id']}。",
                })
                doc.pop("task", None)
                doc.pop("progress", None)
                documents.save(db, doc)
        return True
    job = jobs.claim()
    if job is None:
        version_task = document_versions.claim()
        if version_task is None:
            reading_task = reading_audio.claim()
            if reading_task is None:
                return False
            doc_id, track = reading_task
            try:
                reading_audio.process(doc_id, track)
            except Exception:
                LOGGER.exception("Document %s reading alignment failed", doc_id)
                reading_audio.fail(doc_id, track["generation"], "领读关联失败，请重试。")
            return True
        doc, source, completed = version_task
        try:
            document_versions.generate(doc, source, completed)
        except Exception:
            LOGGER.exception("Document %s versions failed", doc["id"])
            document_versions.save_result(doc["id"], source, completed,
                                          {"worker": "后台生成异常，请重试。"})
        return True
    try:
        process(job)
    except Exception:
        LOGGER.exception("Job %s failed", job["id"])
        if job["state"] == "running":
            job.update(state="failed", message="后台处理异常，请重试。")
            jobs.save(job)
    return True


def main():
    logging.basicConfig(level=logging.INFO)
    import tenancy
    tenancy.bootstrap()
    tenancy.initialize_all()
    with (jobs.DATA / "worker.lock").open("a") as lock:
        # Only one worker may recover and consume this queue at a time.
        fcntl.flock(lock, fcntl.LOCK_EX)
        for org in tenancy.org_ids():
            with tenancy.context(org):
                jobs.recover()
                documents.recover()
                document_versions.recover()
                reading_audio.recover()
        while True:
            progressed = False
            # 逐组织消费各自隔离的队列；组织上下文贯穿连接/文件/对象存储。
            for org in tenancy.org_ids():
                with tenancy.context(org):
                    if process_next():
                        progressed = True
            if not progressed:
                time.sleep(1)


if __name__ == "__main__":
    main()
