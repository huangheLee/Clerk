"""Persistent document review and background work."""
import json
import logging
import re
import time
import uuid
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from functools import partial
from zoneinfo import ZoneInfo

import asr
import jobs

LOGGER = logging.getLogger(__name__)
FORMATS = {"script": "讲稿", "notes": "笔记", "handout": "讲义"}
WORKING = {"queued", "running"}
SETTLED = {"kept", "proper_noun", "accepted", "auto", "rule", "rolled_back"}
APPLIED = {"accepted", "auto", "rule"}
TEXT_BLOCK = 6500
WORKFLOW_PROMPT_KEYS = (
    "review", "split", "structure", "translation_english", "translation_bilingual",
    "compose_script", "compose_notes",
)
DEFAULT_WORKFLOW_PROMPTS = {
    "review": (
        '逐字校对语音识别稿。返回 JSON 对象 {"edits":[{"before":"稿中待替换的最小词组",'
        '"after":"替换后的片段","reason":"说明","certainty":"certain 或 uncertain"}]}。'
        "仅找识别错误，保留口语、行文、事实、数字、专名。"
        "before 中文不超过6个汉字、英文不超过4个单词；在原文中重复时另附 context 字段，逐字摘录包含该 before 的唯一原句。"
        "只有上下文足以确定的明显错字、同音误写、连写错误才标 certain。"
        "涉及数字、姓名、机构、术语及其他语义判断，一律标 uncertain。无建议时返回空数组。"
        "当前分组：{{current_group}}。常用词清单（这些词本身不要改动）：\n{{proper_nouns}}\n"
        "固定文本替换清单：\n{{replacement_rules}}\n"
        "输入为 JSON 时，只校对 current。reference 来自同系列的另一篇文章，只用于了解术语、专名、外语表达和惯用写法；rules 为候选转换。"
        "两篇文章可以讨论不同内容。不要对齐句段、补写参考文章里的内容，或因为说法不同就替换。"
        "先独立阅读 current，定位在本句实际含义下疑似误听的词，再用参考用词核对读音和写法。"
        "例如参考里有 oh，shangti，当前在讨论身体健康时仍应保留“身体”。"
        "逐处判断同音、近音及跨语言误识别。仅当原词明显不合前后文、替换后语义吻合且读音相近，"
        "才可对参考文章中确切出现的词语或候选转换标 certain。这是上述专名和术语不确定规则的唯一例外。"
        "这类修改必须附加 source 字段（reference 或 rules），reason 解释当前句意为何排除原词、候选词如何符合句意和读音。"
        "before 和 after 只写最小完整词组，保留参考写法。before 重复时另附 context 字段，逐字摘录包含本次 before 的唯一原句。"
        "用词合理时保留，存疑标 uncertain。禁止照搬参考文章内容或修改参考文章。"
    ),
    "split": (
        'current 是依原文顺序编号的片段。按语义将转录文字拆成短段，通常每段一到三句。'
        '在明显转入另一主题时添加原文语言的小标题。previous 仅供理解上下文。'
        '保留已有标题、列表、代码和段落结构。只选需要新增段落的位置。'
        '返回 JSON {"breaks":[{"id":3,"heading":"可选的小标题"}]}。'
        'id 填新段第一个片段的编号。普通分段省略 heading。无需修改返回空数组。'
        '原文语言：{{source_language}}。'
    ),
    "structure": (
        '根据当前段落的语义提取层级结构。段落编号 id 表示原文位置。仅在主要话题或子话题开始处添加简短标题，'
        '标题不带序号，使用原文语言。主要话题用二级标题，其下的子话题用三级标题。延续上一批的结构，避免重复已有标题。'
        '仅选可用编号 eligible。返回 JSON {"headings":[{"id":1,"level":2,"title":"标题"}]}。'
        '无需添加时返回空数组。原文语言：{{source_language}}。'
    ),
    "translation_english": (
        "完整翻译为{{target_language}}，保留段落、数字、专名和 Markdown 格式。"
        "专有名词中英文对照（只填写一侧时沿用原词，不自行猜测另一侧写法）：\n{{proper_nouns}}\n"
        "若原文已经是英文，保留英文原文。不要增删原文信息。"
    ),
    "translation_bilingual": (
        '逐段翻译并保持中英文段落对应。返回 JSON {"paragraphs":[{"en":"英文译文","zh":"简体中文译文"}]}。'
        "输入是原文段落组成的 JSON 数组。按原顺序逐一对应，每段返回一个对象，不能合并或遗漏。"
        "保留原文内容、数字、专名和 Markdown 格式。英语原文保留在 en 中。"
        "相邻片段可能属于同一句话，结合上下文翻译。每个字段只写对应片段的译文，禁止在字段内另起段落。"
        "专有名词中英文对照（只填写一侧时沿用原词，不自行猜测另一侧写法）：\n{{proper_nouns}}\n"
        "本稿原文语言为{{source_language}}。当只要求一种目标语言时，只输出该语言的纯文本译文，不要 JSON。"
    ),
    "compose_script": (
        "把素材整理成可直接朗读的讲稿正文。修正转写口误，保留原文语言、论点、数字、专名和顺序。"
        "只整理原文，不新增原文没有的事实。分段处理时避免新增开场、结语和重复标题。"
    ),
    "compose_notes": (
        "使用素材原文的主要语言整理笔记。按主题列要点，保留关键事实、数字及明确的行动项。"
        "只整理原文，不新增原文没有的事实。分段输出应便于合并，合并时去重并保留重要细节。"
    ),
}
WORKFLOW_TEMPLATE_KEYS = ("title", "bilingual", "script", "notes")
DEFAULT_WORKFLOW_TEMPLATES = {
    "title": "{年月日}-{标题}",
    "bilingual": "{{中文}}\n\n> {{英文}}",
    "script": "使用连贯的讲稿正文。确有必要时可用 Markdown 表格呈现对照信息或数据。",
    "notes": "使用 Markdown 标题和列表整理笔记。确有必要时可用 Markdown 表格呈现对照信息或数据。",
}
LANGUAGES = {
    "zh": "简体中文", "zh-Hant": "繁体中文", "en": "英语", "ja": "日语",
    "ko": "韩语", "fr": "法语", "de": "德语", "es": "西班牙语",
}


def initialize():
    with closing(jobs.connection()) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS annotations (
            doc TEXT, view TEXT, id TEXT PRIMARY KEY, owner TEXT, data TEXT NOT NULL)""")
        db.execute("CREATE INDEX IF NOT EXISTS annotations_doc ON annotations(doc,view)")
        db.execute("""CREATE TABLE IF NOT EXISTS documents (
            id TEXT PRIMARY KEY, state TEXT NOT NULL, updated REAL NOT NULL, data TEXT NOT NULL
        )""")
        db.execute("CREATE INDEX IF NOT EXISTS documents_state ON documents(state, updated)")
        db.execute("""CREATE TABLE IF NOT EXISTS document_versions (
            id TEXT PRIMARY KEY, source TEXT NOT NULL, state TEXT NOT NULL, result TEXT NOT NULL)""")
        db.execute("CREATE INDEX IF NOT EXISTS document_versions_state ON document_versions(state)")
        db.execute("""CREATE TABLE IF NOT EXISTS document_version_edits (
            id TEXT NOT NULL, view TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (id, view))""")
        db.execute("""CREATE TABLE IF NOT EXISTS editor_images (
            id TEXT PRIMARY KEY, created REAL NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL
        )""")
        db.execute("""CREATE TABLE IF NOT EXISTS document_revision_history (
            id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, created REAL NOT NULL,
            version INTEGER NOT NULL, data TEXT NOT NULL)""")
        db.execute("CREATE INDEX IF NOT EXISTS document_revision_history_doc ON document_revision_history(doc_id, created DESC)")
        db.execute("""CREATE TABLE IF NOT EXISTS document_reading (
            doc_id TEXT PRIMARY KEY, data TEXT NOT NULL)""")
        db.execute("""CREATE TABLE IF NOT EXISTS legacy_task_groups (
            name TEXT PRIMARY KEY, group_id TEXT NOT NULL)""")
        db.execute("""CREATE TABLE IF NOT EXISTS task_group_members (
            job_id TEXT PRIMARY KEY, group_id TEXT NOT NULL)""")
        db.execute("CREATE TABLE IF NOT EXISTS workspace_settings (key TEXT PRIMARY KEY, data TEXT NOT NULL)")


def preferences(db=None):
    if db is None:
        with closing(jobs.connection()) as owned:
            return preferences(owned)
    row = db.execute("SELECT data FROM workspace_settings WHERE key = 'dictionary'").fetchone()
    data = json.loads(row[0]) if row else {}
    if "groups" not in data:
        data = {
            "groups": {"默认": {"words": data.get("words", []), "rules": data.get("rules", {})}},
            "context_rules": data.get("context_rules", {})
        }
    if "task_groups" not in data:
        # Legacy dictionaries need stable IDs even before the first write.
        data["task_groups"] = [
            {"id": uuid.uuid5(uuid.NAMESPACE_URL, "zijing-group:" + name).hex, "name": name, "note": ""}
            for name in data["groups"]
        ]
    if "workbenches" not in data:
        # 旧画布按稳定分组 ID 迁移，分组改名或排序后仍属于同一分组。
        data["workbenches"] = {}
        if data.get("workbench") and data["task_groups"]:
            data["workbenches"][data["task_groups"][0]["id"]] = data["workbench"]
    data["workflow_prompts"] = normalize_workflow_prompts(data.get("workflow_prompts", {}))
    data["workflow_templates"] = normalize_workflow_templates(data.get("workflow_templates", {}))
    return data


def normalize_workflow_templates(templates):
    if not isinstance(templates, dict):
        templates = {}
    return {key: templates.get(key) if isinstance(templates.get(key), str) and templates[key].strip()
            else DEFAULT_WORKFLOW_TEMPLATES[key] for key in WORKFLOW_TEMPLATE_KEYS}


def render_title_template(title, kind, templates=None):
    templates = normalize_workflow_templates(templates)
    values = {"年月日": datetime.now(ZoneInfo("Asia/Shanghai")).strftime("%Y年%m月%d日"),
              "标题": title, "类型": kind}
    rendered = re.sub(r"\{(年月日|标题|类型)\}", lambda match: values[match.group(1)], templates["title"])
    return rendered.strip() or f"{title} · {kind}"


def with_output_template(prompt, key, templates=None):
    templates = normalize_workflow_templates(templates)
    return prompt + "\n\n输出格式模板（遵守其格式要求；模板中的表格可按内容需要使用）：\n" + templates[key]


def format_bilingual_pair(chinese, english, templates=None):
    template = normalize_workflow_templates(templates)["bilingual"]
    return re.sub(r"\{\{(中文|英文)\}\}",
                  lambda match: chinese if match.group(1) == "中文" else english, template)


def normalize_workflow_prompts(prompts):
    if not isinstance(prompts, dict):
        prompts = {}
    if set(WORKFLOW_PROMPT_KEYS).issubset(prompts):
        return {key: prompts[key] if isinstance(prompts[key], str) else DEFAULT_WORKFLOW_PROMPTS[key]
                for key in WORKFLOW_PROMPT_KEYS}
    # Migrate the earlier supplemental prompt fields into the extracted full prompts.
    result = dict(DEFAULT_WORKFLOW_PROMPTS)
    for old_key, new_keys in {
        "review": ("review",), "split": ("split",), "structure": ("structure",),
        "translation": ("translation_english", "translation_bilingual"),
        "compose": ("compose_script", "compose_notes"),
    }.items():
        extra = prompts.get(old_key, "")
        if isinstance(extra, str) and extra.strip():
            for key in new_keys:
                result[key] += "\n\n" + extra.strip()
    return result


def render_workflow_prompt(key, variables=None, prompts=None):
    templates = prompts if isinstance(prompts, dict) else DEFAULT_WORKFLOW_PROMPTS
    template = templates.get(key, DEFAULT_WORKFLOW_PROMPTS[key])
    if not isinstance(template, str) or not template.strip():
        template = DEFAULT_WORKFLOW_PROMPTS[key]
    values = variables or {}
    return re.sub(r"{{\s*([a-z_]+)\s*}}", lambda match: str(values.get(match.group(1), match.group(0))), template)


def group_word_pairs(group_data):
    """Read bilingual proper-noun entries, migrating legacy flat terms in memory."""
    pairs = group_data.get("word_pairs") if isinstance(group_data, dict) else None
    if isinstance(pairs, list):
        normalized = [
            {"zh": pair.get("zh", "").strip(), "en": pair.get("en", "").strip(),
             "explanation": pair.get("explanation", "").strip() if isinstance(pair.get("explanation", ""), str) else ""}
            for pair in pairs if isinstance(pair, dict)
            and isinstance(pair.get("zh", ""), str) and isinstance(pair.get("en", ""), str)
            and (pair.get("zh", "").strip() or pair.get("en", "").strip())
        ]
        covered = {value for pair in normalized for value in (pair["zh"], pair["en"]) if value}
        normalized.extend({"zh": word, "en": ""} for word in group_data.get("words", [])
                          if isinstance(word, str) and word.strip() and word.strip() not in covered)
        return normalized
    words = group_data.get("words", []) if isinstance(group_data, dict) else []
    return [{"zh": word.strip(), "en": "", "explanation": ""}
            for word in words if isinstance(word, str) and word.strip()]


def translation_glossary(group_data):
    entries = []
    for pair in group_word_pairs(group_data):
        name = f"{pair['zh']} → {pair['en']}" if pair["zh"] and pair["en"] else pair["zh"] or pair["en"]
        if pair.get("explanation"):
            name += f"（{pair['explanation']}）"
        entries.append(name)
    return "\n".join(entries) or "（无）"


def translation_prompt(key, variables=None, prompts=None):
    values = dict(variables or {})
    template_set = prompts if isinstance(prompts, dict) else DEFAULT_WORKFLOW_PROMPTS
    template = template_set.get(key, DEFAULT_WORKFLOW_PROMPTS[key])
    glossary = values.get("proper_nouns", "")
    rendered = render_workflow_prompt(key, values, prompts)
    # Older saved full prompts predate this variable. Keep translations using the glossary after upgrade.
    if glossary and not re.search(r"{{\s*proper_nouns\s*}}", template):
        rendered += "\n\n专有名词中英文对照（只填写一侧时沿用原词，不自行猜测另一侧写法）：\n" + glossary
    return rendered


def document_group_data(doc, settings=None):
    settings = settings or preferences()
    with closing(jobs.connection()) as db:
        group = decision_group(db, doc, settings)
    return settings.get("groups", {}).get(group["name"], {}) if group else {}


def save_preferences(db, data):
    db.execute("INSERT OR REPLACE INTO workspace_settings VALUES ('dictionary', ?)",
               (json.dumps(data, ensure_ascii=False),))


def task_members(db, ids):
    if not ids:
        return {}
    marks = ",".join("?" for _ in ids)
    return dict(db.execute(f"SELECT job_id, group_id FROM task_group_members "
                           f"WHERE group_id != '' AND job_id IN ({marks})", ids))


def decision_group(db, doc, settings):
    # 文档显式选择的分组优先，其次沿用来源任务的分组，最后回退到默认分组。
    group_id = doc.get("group_id")
    if not group_id:
        origin = doc.get("origin")
        group_id = task_members(db, [origin]).get(origin) if origin else None
    groups = settings["task_groups"]
    fallback = next((g for g in groups if g["name"] == "默认"), groups[0])
    return next((g for g in groups if g["id"] == group_id), fallback)


def read(db, doc_id):
    row = db.execute("SELECT data FROM documents WHERE id = ?", (doc_id,)).fetchone()
    return json.loads(row[0]) if row else None


def get(doc_id):
    with closing(jobs.connection()) as db:
        return read(db, doc_id)


def detect_source_view(body):
    text = re.sub(r"https?://\S+|\b[\w.+-]+@[\w.-]+\b", "", body)
    han = len(re.findall(r"[\u3400-\u9fff]", text))
    latin_words = len(re.findall(r"[A-Za-z]+(?:['’-][A-Za-z]+)*", text))
    other = len(re.findall(r"[\u3040-\u30ff\uac00-\ud7af\u0400-\u052f\u0600-\u06ff\u0900-\u0dff\u0e00-\u0e7f]", text))
    if han and han > latin_words and not re.search(r"[\u3040-\u30ff]", text) and han > other:
        return "zh"
    if latin_words and latin_words * 3 > other:
        return "en"
    return "original" if other or text.strip() else "zh"


def source_view(doc):
    return doc.get("source_view") or detect_source_view(doc["body"])


def create(db, title, body, doc_id=None, origin=None, format_name="转录"):
    doc = {
        "id": doc_id or uuid.uuid4().hex, "title": title, "body": body,
        "origin": origin, "kind": format_name, "version": 0, "state": "idle",
        "source_view": detect_source_view(body),
        "updated": time.time(), "saved": False, "review": [], "children": [],
    }
    db.execute("INSERT INTO documents VALUES (?, ?, ?, ?)",
               (doc["id"], doc["state"], doc["updated"], json.dumps(doc, ensure_ascii=False)))
    record_history(db, doc)
    return doc


def save(db, doc):
    doc["updated"] = time.time()
    db.execute("UPDATE documents SET state = ?, updated = ?, data = ? WHERE id = ?",
               (doc["state"], doc["updated"], json.dumps(doc, ensure_ascii=False), doc["id"]))


def record_history(db, doc):
    snapshot = {key: doc[key] for key in ("title", "body", "lake") if key in doc}
    revision_id = uuid.uuid4().hex
    db.execute("INSERT INTO document_revision_history VALUES (?, ?, ?, ?, ?)",
               (revision_id, doc["id"], doc.get("updated", time.time()), doc.get("version", 0),
                json.dumps(snapshot, ensure_ascii=False)))
    return {"id": revision_id, "doc_id": doc["id"], "created": doc.get("updated", time.time()),
            "version": doc.get("version", 0), **snapshot}


def history(db, doc_id):
    rows = db.execute("""SELECT id, created, version, data FROM document_revision_history
        WHERE doc_id = ? ORDER BY created DESC, rowid DESC""", (doc_id,))
    return [{"id": revision_id, "created": created, "version": version, **json.loads(data)}
            for revision_id, created, version, data in rows]


def history_summaries(db, doc_id):
    rows = db.execute("""SELECT id, created, version, json_extract(data, '$.title')
        FROM document_revision_history WHERE doc_id = ? ORDER BY created DESC, rowid DESC""", (doc_id,))
    return [{"id": revision_id, "created": created, "version": version, "title": title}
            for revision_id, created, version, title in rows]


def history_entry(db, doc_id, revision_id):
    row = db.execute("""SELECT created, version, data FROM document_revision_history
        WHERE doc_id = ? AND id = ?""", (doc_id, revision_id)).fetchone()
    if not row:
        return None
    return {"id": revision_id, "created": row[0], "version": row[1], **json.loads(row[2])}


def list_documents(db=None):
    if db is None:
        with closing(jobs.connection()) as connection:
            return list_documents(connection)
    rows = db.execute("""SELECT id, json_extract(data, '$.title'), updated,
        json_extract(data, '$.kind'), json_extract(data, '$.origin'), rowid, json_extract(data, '$.version')
        FROM documents WHERE json_extract(data, '$.saved') = 1 ORDER BY updated DESC""")
    keys = ("id", "title", "updated", "kind", "origin", "creation_order", "version")
    docs = [dict(zip(keys, row)) for row in rows]
    row = db.execute("SELECT data FROM workspace_settings WHERE key = 'directory'").fetchone()
    layout = json.loads(row[0]) if row else []
    positions = {key: (index, parent) for index, (key, parent) in enumerate(layout)}
    ids = {doc["id"] for doc in docs}
    for doc in docs:
        default = doc["origin"] if doc["kind"] != "转录" else None
        doc["position"], parent = positions.get(doc["id"], (-1, default))
        doc["parent"] = parent if parent in ids else None
    return docs


def move_document(db, source, target, placement):
    docs = sorted(list_documents(db), key=lambda doc: doc["position"])
    entries = {doc["id"]: doc for doc in docs}
    if source not in entries or source == target or (target != "" and target not in entries):
        raise ValueError("请选择不同的已保存文档。")
    # target 为空字符串表示移到顶层（根目录），追加到末尾。
    parent = None if target == "" else (target if placement == "inside" else entries[target]["parent"])
    ancestor = parent
    while ancestor:
        if ancestor == source:
            raise ValueError("不能将文档移入自己的子目录。")
        ancestor = entries[ancestor]["parent"]
    moving = entries[source]
    moving["parent"] = parent
    docs.remove(moving)
    if target == "":
        index = len(docs)
    else:
        index = len(docs) if placement == "inside" else docs.index(entries[target]) + int(placement == "after")
    docs.insert(index, moving)
    save_layout(db, docs)


def save_layout(db, docs):
    layout = [(doc["id"], doc["parent"]) for doc in docs]
    db.execute("INSERT OR REPLACE INTO workspace_settings VALUES ('directory', ?)", (json.dumps(layout),))


def delete_document(db, doc_id):
    docs = sorted(list_documents(db), key=lambda doc: doc["position"])
    target = next((doc for doc in docs if doc["id"] == doc_id), None)
    if target:
        children = [doc for doc in docs if doc["parent"] == doc_id]
        siblings = [doc for doc in docs if doc["parent"] != doc_id]
        for child in children:
            child["parent"] = target["parent"]
        index = siblings.index(target)
        siblings[index:index + 1] = children
        save_layout(db, siblings)
    db.execute("DELETE FROM document_version_edits WHERE id = ?", (doc_id,))
    db.execute("DELETE FROM document_versions WHERE id = ?", (doc_id,))
    db.execute("DELETE FROM document_revision_history WHERE doc_id = ?", (doc_id,))
    db.execute("DELETE FROM document_reading WHERE doc_id = ?", (doc_id,))
    db.execute("DELETE FROM annotations WHERE doc = ?", (doc_id,))
    db.execute("DELETE FROM documents WHERE id = ?", (doc_id,))


def claim():
    with jobs.transaction() as db:
        row = db.execute("SELECT data FROM documents WHERE state = 'queued' ORDER BY updated LIMIT 1").fetchone()
        if not row:
            return None
        doc = json.loads(row[0])
        doc["state"] = "running"
        save(db, doc)
        return doc


def recover():
    with jobs.transaction() as db:
        for row in db.execute("SELECT data FROM documents WHERE state = 'running'").fetchall():
            doc = json.loads(row[0])
            doc["state"] = "queued"
            save(db, doc)


def blocks(text, limit=4600):
    while len(text) > limit:
        cut = max(text.rfind(separator, limit // 2, limit) for separator in ("\n", "。", "！", "？", ". "))
        cut = cut + 1 if cut >= 0 else limit
        yield text[:cut]
        text = text[cut:]
    if text:
        yield text


def structured(prompt, text, field):
    result = asr.edit_text(prompt, text, json_output=True)
    try:
        values = json.loads(result)[field]
        if not isinstance(values, list):
            raise TypeError
        return values
    except (ValueError, KeyError, TypeError):
        raise asr.ServiceError("模型未返回可用的结构化结果，请重试。") from None


def extract_names(body):
    prompt = (
        '提取原文中值得加入语音转录词表的专有名词，包括人名、机构、地名、品牌、产品、'
        '项目和特定技术名称。优先重要、易误识别的名称，保留原文完整拼写和大小写，'
        '排除普通名词、泛称、整句和网址。不翻译、不推测。返回 {"words":["名称"]}，没有则返回空数组。'
    )
    names = {}
    previous = ""
    for block in text_blocks(body):
        # Include context for names spanning a block boundary.
        passage = previous + block
        previous = block[-100:]
        if not block.strip():
            continue
        for value in structured(prompt, passage, "words"):
            if not isinstance(value, str):
                continue
            word = value.strip()
            if (0 < len(word) <= 100 and word.isprintable() and word in passage
                    and len(word.encode()) <= 240 and any(c.isalpha() for c in word)):
                names.setdefault(word, None)
    return list(names)


def extract_replacement_rules(before, after):
    """Suggest exact, reviewable correction pairs grounded in both texts."""
    prompt = (
        '比较转录原文与人工纠错稿，只找有充分证据的语音识别错误修正。'
        '输出 JSON 对象 {"rules":[{"before":"原文中的最小错误词组", "after":"纠正后的对应词组"}]}。'
        '只返回可作为固定替换规则的稳定词语映射：原词必须逐字出现在转录原文，'
        '新词必须逐字出现在纠错稿；忽略标点、空格、段落、语序、增删句、改写和无法可靠对齐的内容。'
        'before 和 after 应尽量短，不超过 60 个字符，不能相同；不要输出整句或推断新内容。'
        '相同错误只输出一次，最多 100 条。'
    )
    material = json.dumps({"before": before, "after": after}, ensure_ascii=False)
    rules = []
    seen = set()
    for rule in structured(prompt, material, "rules"):
        if not isinstance(rule, dict):
            continue
        original, replacement = rule.get("before"), rule.get("after")
        if (not isinstance(original, str) or not isinstance(replacement, str)
                or not original.strip() or not replacement.strip() or original == replacement
                or len(original) > 60 or len(replacement) > 60 or not original.isprintable()
                or not replacement.isprintable() or original not in before or replacement not in after):
            continue
        pair = (original, replacement)
        if pair not in seen:
            seen.add(pair)
            rules.append({"before": original, "after": replacement})
        if len(rules) == 100:
            break
    return rules


def apply_rules(text, rules):
    if not rules:
        return text, []
    pattern = re.compile("|".join(re.escape(term) for term in sorted(rules, key=len, reverse=True)))
    applied = []

    def replace(match):
        original = match.group()
        replacement = rules[original]
        if original != replacement:
            applied.append({"before": original, "after": replacement, "status": "rule", "reason": "固定替换规则"})
        return replacement

    return pattern.sub(replace, text), applied


def reference_passages(reference, block):
    if len(reference) <= 12000:
        return reference
    # Match nearby wording even when a transcribed name itself has no shared characters.
    def phrases(text):
        text = re.sub(r"\s+", "", text.lower())
        return {text[i:i + 3] for i in range(len(text) - 2)}

    target = phrases(block)
    passages = list(blocks(reference, 2000))
    ranked = sorted(range(len(passages)), key=lambda i: len(target & phrases(passages[i])), reverse=True)
    return "\n…\n".join(passages[i] for i in sorted(ranked[:6]))


def within_phrase_limit(text):
    """The review list only shows phrase-level edits: at most 6 Chinese characters or 4 English words."""
    return len(re.findall(r"[\u4e00-\u9fff]", text)) <= 6 and len(re.findall(r"[A-Za-z]+", text)) <= 4


def review_text(body, settings, reference="", decided=(), progress=None):
    """Proofread one pass; findings stay pending for a human decision, only fixed rules rewrite the body.
    `decided` holds original terms the user already settled, so they stay untouched.
    `progress(done, total)` reports scanned blocks so the UI can show a progress bar."""
    # Merge all groups' words and rules
    all_words = []
    all_rules = {}
    groups = settings.get("groups", {})
    for group_data in groups.values():
        if isinstance(group_data, dict):
            all_words.extend(group_data.get("words", []))
            all_rules.update(group_data.get("rules", {}))
    
    body, audit = apply_rules(body, all_rules)
    skip = {*decided, *all_words}
    replacement_hint = "\n".join(f"{before} → {after or '（删除）'}" for before, after in all_rules.items())
    variables = {
        "current_group": "、".join(groups) or "（无）",
        "proper_nouns": "\n".join(dict.fromkeys(all_words)) or "（无）",
        "replacement_rules": replacement_hint or "（无）",
    }
    prompt = render_workflow_prompt("review", variables, settings.get("workflow_prompts"))
    offset = 0
    context_rules = settings.get("context_rules", {})
    block_list = list(blocks(body))
    if progress:
        progress(0, len(block_list))
    for done, block in enumerate(block_list, 1):
        changes = []
        hints = {term: value for term, value in context_rules.items() if term in block}
        passages = reference_passages(reference, block)
        instructions, material = prompt, block
        if passages or hints:
            material = json.dumps({"current": block, "reference": passages, "rules": hints}, ensure_ascii=False)
        for edit in structured(instructions, material, "edits"):
            if not isinstance(edit, dict):
                continue
            before, after = edit.get("before"), edit.get("after")
            if (not isinstance(before, str) or not isinstance(after, str) or not before.strip()
                    or before == after or len(before) > 240 or len(after) > 240
                    or not within_phrase_limit(before) or before in skip):
                continue
            context = before if block.count(before) == 1 else edit.get("context")
            if not isinstance(context, str) or context.count(before) != 1 or block.count(context) != 1:
                continue
            start = block.index(context) + context.index(before)
            reason = edit.get("reason")
            reason = reason.strip()[:200] if isinstance(reason, str) else ""
            source = edit.get("source")
            supported = ((source == "reference" and after in passages)
                         or (source == "rules" and hints.get(before) == after))
            certain = (edit.get("certainty") == "certain" and len(before) <= 40 and bool(after.strip())
                       and (not source or (supported and bool(reason)))
                       and not re.search(r"\d", before + after)
                       and not any(word in before and word not in after for word in all_words))
            changes.append((start, before, after, reason, certain, source == "reference" and supported))
        cursor = 0
        for start, before, after, reason, certain, from_reference in sorted(changes):
            if start < cursor:
                continue
            offset += start - cursor
            audit.append({"before": before, "after": after, "reason": reason,
                          "id": uuid.uuid4().hex, "offset": offset, "status": "pending",
                          "certainty": "certain" if certain else "uncertain"})
            if from_reference:
                audit[-1]["source"] = "reference"
            offset += len(before)
            cursor = start + len(before)
        offset += len(block) - cursor
        if progress:
            progress(done, len(block_list))
    return body, audit


def decided_terms(review):
    """Original terms the user already settled, which a repeated review must leave alone."""
    return {edit["before"] for edit in review if edit.get("status") in SETTLED}


def locate(term, offset, original, body):
    """Point a settled record at its own occurrence again after the body moved under it."""
    if not term:
        return offset
    occurrence, found = original[:offset].count(term), -1
    for _ in range(occurrence + 1):
        found = body.find(term, found + 1)
        if found < 0:
            return offset
    return found


def carry_decisions(previous, audit, original, body):
    """Keep settled corrections on record so a repeated review neither relists nor loses them."""
    carried = []
    for edit in previous:
        if edit.get("status") not in SETTLED:
            continue
        term = edit["after"] if edit["status"] in APPLIED else edit["before"]
        edit["offset"] = locate(term, edit.get("offset", 0), original, body)
        carried.append(edit)
    return sorted(carried + audit, key=lambda edit: edit.get("offset", 0))


def learn_context_rules(db, audit, original):
    settings = preferences(db)
    rules = settings.setdefault("context_rules", {})
    
    # Collect all words and rules from all groups
    all_words = set()
    all_rules = {}
    for group_data in settings.get("groups", {}).values():
        if isinstance(group_data, dict):
            all_words.update(group_data.get("words", []))
            all_rules.update(group_data.get("rules", {}))
    
    candidates = {}
    for edit in audit:
        if edit.get("source") != "reference":
            continue
        before, after = edit["before"], edit["after"]
        if (before in original.get("context_rules", {}) or before in rules or before in all_rules
                or before in all_words or "=>" in before or len(after) > 40
                or before != before.strip() or after != after.strip() or re.search(r"[\r\n\x00]", before + after)):
            continue
        candidates.setdefault(before, {})[after] = edit
    for before, alternatives in candidates.items():
        if len(alternatives) == 1 and len(rules) < 300:
            after, edit = next(iter(alternatives.items()))
            rules[before] = after
            edit["learned"] = True
    if candidates:
        save_preferences(db, settings)


def split_topics(text):
    """Assign contiguous, original passages to topic documents without dropping text."""
    grouped = {}
    for block in blocks(text):
        passages = [part for part in re.findall(r"[^\n。！？]+[。！？]*|\n+|[。！？]+", block) if part]
        if not passages:
            continue
        paragraphs = []
        paragraph = ""
        for part in passages:
            paragraph += part
            if len(paragraph) >= 100 or ("\n" in part and paragraph.strip()):
                paragraphs.append(paragraph)
                paragraph = ""
        if paragraph:
            paragraphs.append(paragraph)
        known = "、".join(list(grouped)[:40])
        prompt = (
            '为编号原文段落分配主题。返回 JSON {"topics":[{"title":"简短主题","paragraphs":[1,2]}]}。'
            "每个编号恰好使用一次，主题按讨论内容归类。重复的主题沿用完全相同的标题。"
            f"已经使用的主题名称：{known}"
        )
        numbered = "\n".join(f"{i}. {part}" for i, part in enumerate(paragraphs, 1))
        labels = {}
        for topic in structured(prompt, numbered, "topics"):
            if not isinstance(topic, dict) or not isinstance(topic.get("title"), str):
                continue
            title = topic["title"].strip()[:60]
            if not title or not isinstance(topic.get("paragraphs"), list):
                continue
            for index in topic["paragraphs"]:
                if type(index) is int and 1 <= index <= len(paragraphs):
                    labels.setdefault(index, title)
        for i, part in enumerate(paragraphs, 1):
            grouped.setdefault(labels.get(i, "其他讨论"), []).append(part)
    return [{"title": title, "body": "".join(parts).strip(), "kind": "话题"}
            for title, parts in grouped.items() if "".join(parts).strip()]


def text_blocks(text, limit=TEXT_BLOCK):
    start = 0
    while start < len(text):
        end = min(start + limit, len(text))
        if end < len(text):
            for separator in ("\n", "。", ". ", " "):
                match = text.rfind(separator, start + limit // 2, end)
                if match >= 0:
                    end = match + len(separator)
                    break
        yield text[start:end]
        start = end


def render(text, mode, prompts=None, templates=None):
    if not text.strip():
        return "（未识别到语音）"
    if mode == "raw":
        return text
    if prompts is None:
        settings = preferences()
        prompts = settings.get("workflow_prompts", {})
        templates = settings.get("workflow_templates", {})
    else:
        templates = preferences().get("workflow_templates", {})
    blocks = list(text_blocks(text))
    if mode in {"script", "handout"}:
        if mode == "script":
            prompt = render_workflow_prompt("compose_script", {}, prompts)
            prompt = with_output_template(prompt, "script", templates)
        else:
            prompt = "整理为课堂讲义，用 Markdown 标题与列表组织原文概念、定义、步骤与已有示例。"
            if len(blocks) > 1:
                prompt += "仅整理当前段落，避免新增开场、结语和重复标题。"
        return "\n\n".join(asr.edit_text(prompt, block) for block in blocks)
    notes_prompt = with_output_template(render_workflow_prompt("compose_notes", {}, prompts), "notes", templates)
    if len(blocks) == 1:
        return asr.edit_text(notes_prompt, blocks[0])
    summaries = [asr.edit_text(notes_prompt, block) for block in blocks]
    while len("\n\n".join(summaries)) > TEXT_BLOCK and len(summaries) > 1:
        combined = "\n\n".join(summaries)
        reduced = [asr.edit_text(notes_prompt, block)
                   for block in text_blocks(combined)]
        if sum(map(len, reduced)) >= sum(map(len, summaries)):
            return combined
        summaries = reduced
    return asr.edit_text(notes_prompt, "\n\n".join(summaries))


def translate(text, language, source_language="", prompts=None, proper_nouns=""):
    if prompts is None:
        prompts = preferences().get("workflow_prompts", {})
    key = "translation_english" if language == LANGUAGES["en"] else "translation_bilingual"
    prompt = translation_prompt(key, {
        "source_language": source_language or "原文语言", "target_language": language,
        "proper_nouns": proper_nouns,
    }, prompts)
    return "\n\n".join(asr.edit_text(prompt, block) for block in text_blocks(text))


def organize(doc, task):
    body = doc["body"]
    settings = preferences()
    with closing(jobs.connection()) as db:
        selected_group = decision_group(db, doc, settings)
    group_name = selected_group["name"]
    prompts = settings.get("workflow_prompts_by_group", {}).get(group_name, settings.get("workflow_prompts", {}))
    templates = settings.get("workflow_templates_by_group", {}).get(group_name, settings.get("workflow_templates", {}))
    operations = [(mode, FORMATS[mode], partial(render, body, mode, prompts, templates)) for mode in task["modes"]]
    if task["topics"]:
        operations.append(("topics", "话题拆分", partial(split_topics, body)))
    if task["language"]:
        source_language = LANGUAGES.get(source_view(doc), "原文语言")
        operations.append(("translation", f"译文（{task['language']}）",
                           partial(translate, body, task["language"], source_language,
                                   prompts,
                                   translation_glossary(document_group_data(doc, settings)))))
    results = []
    errors = {}

    def collect(key, label, run):
        try:
            value = run()
            if key == "topics":
                results.extend(value)
            else:
                title = render_title_template(doc["title"], label, templates)
                results.append({"title": title, "body": value, "kind": label})
        except asr.ServiceError as exc:
            errors[key] = f"{label}生成失败。{exc}"
        except Exception:
            LOGGER.exception("Document %s operation %s failed", doc["id"], key)
            errors[key] = f"{label}处理异常。请查看 worker 日志，文档 ID {doc['id']}。"

    if len(operations) == 1:
        collect(*operations[0])
    elif operations:
        with ThreadPoolExecutor(max_workers=4) as pool:
            pending = [(key, label, pool.submit(run)) for key, label, run in operations]
            for key, label, future in pending:
                collect(key, label, future.result)
    return results, errors


def split_paragraphs(body, prompts=None, source_language="原文语言"):
    """Give each possible break a stable ID and insert boundaries into the original."""
    if prompts is None:
        prompts = preferences().get("workflow_prompts", {})
    output = []
    previous = ""
    for block in blocks(body):
        starts = [0]
        # Include clause and word boundaries for transcripts with sparse punctuation.
        for match in re.finditer(r"""[。！？!?；;，,、]+[”’」』"']*[^\S\n]*|\.(?=\s)\s*|\n+|[ \t]+""", block):
            if match.end() < len(block) and (not match.group().isspace() or
                    "\n" in match.group() or match.end() - starts[-1] >= 80):
                starts.append(match.end())
        units = [{"id": n, "text": block[start:end]}
                 for n, (start, end) in enumerate(zip(starts, starts[1:] + [len(block)]), 1)]
        prompt = render_workflow_prompt("split", {"source_language": source_language}, prompts)
        material = json.dumps({"previous": previous, "current": units}, ensure_ascii=False)
        points = structured(prompt, material, "breaks")
        selected = {}
        for point in points:
            if not isinstance(point, dict):
                continue
            number = str(point.get("id", "")).strip()
            if not re.fullmatch(r"[0-9]{1,5}", number) or not 1 <= int(number) <= len(starts):
                continue
            heading = point.get("heading")
            title = " ".join(heading.split())[:120] if isinstance(heading, str) else ""
            pos = starts[int(number) - 1]
            selected[pos] = selected.get(pos) or title
        if points and not selected:
            raise asr.ServiceError("模型未返回有效的段落编号，原文已保留。")
        cursor = 0
        for pos, title in sorted(selected.items()):
            output.append(block[cursor:pos])
            prefix = (previous + block[:pos]).rstrip(" \t")
            if prefix and not prefix.endswith("\n\n"):
                output.append("\n" if prefix.endswith("\n") else "\n\n")
            if title:
                output.append("## " + title + "\n\n")
            cursor = pos
        output.append(block[cursor:])
        previous = block[-400:]
    return "".join(output)


def chinese_ordinal(number):
    digits = "零一二三四五六七八九"
    if number < 10:
        return digits[number]
    for magnitude, suffix in ((10000, "万"), (1000, "千"), (100, "百"), (10, "十")):
        if number >= magnitude:
            high, low = divmod(number, magnitude)
            prefix = "" if magnitude == 10 and high == 1 else chinese_ordinal(high)
            gap = "零" if 0 < low < magnitude // 10 else ""
            tail = chinese_ordinal(low) if low else ""
            if low >= 10 and tail.startswith("十"):
                tail = "一" + tail
            return prefix + suffix + gap + tail


def extract_structure(body, prompts=None, source_language="原文语言"):
    import publishing

    if prompts is None:
        prompts = preferences().get("workflow_prompts", {})

    def plain_title(value):
        value = re.sub(r"^#{1,6}\s+", "", value.strip())
        return re.sub(r"^(?:[0-9]+|[一二三四五六七八九十百千万零]+)、\s*", "", value).strip().casefold()

    lines = body.splitlines(keepends=True)
    # Only insert before top-level prose. Lists, tables and code remain intact.
    units = []
    eligible = set()
    existing_titles = set()
    paragraph_lengths = []
    preceding_heading = False
    for token in publishing.markdown_parser().parse(body):
        if token.level or not token.map or token.type == "inline":
            continue
        start, end = token.map
        heading = token.type == "heading_open"
        if heading or token.type == "paragraph_open":
            units.append({"id": start + 1, "text": "".join(lines[start:end]).strip()[:1800]})
            if heading:
                existing_titles.add(plain_title(units[-1]["text"]))
            else:
                paragraph_lengths.append(len(units[-1]["text"]))
            if not heading and not preceding_heading:
                eligible.add(start + 1)
        preceding_heading = heading

    prompt = render_workflow_prompt("structure", {"source_language": source_language}, prompts)
    insertions = {}
    section = ""
    batch = []
    size = 0
    for index, unit in enumerate(units):
        batch.append(unit)
        size += len(unit["text"])
        if size < 5000 and index + 1 < len(units):
            continue
        allowed = {item["id"] for item in batch} & eligible
        if allowed:
            material = {"section": section, "paragraphs": batch, "eligible": sorted(allowed)}
            headings = structured(prompt, json.dumps(material, ensure_ascii=False), "headings")
            for item in headings:
                if not isinstance(item, dict) or type(item.get("id")) is not int or item["id"] not in allowed:
                    continue
                title = item.get("title")
                if not isinstance(title, str) or not title.strip():
                    continue
                if plain_title(title) in existing_titles:
                    continue
                level = 3 if str(item.get("level")) == "3" else 2
                insertions[item["id"]] = (level, " ".join(title.split())[:120])
        for item in batch:
            point = insertions.get(item["id"])
            if point and point[0] == 2:
                section = point[1]
            elif item["text"].startswith("#"):
                section = item["text"][:120]
        batch = []
        size = 0
    ordered = sorted(insertions.items())
    sections = []
    for _, (level, _) in ordered:
        if level == 2 or not sections:
            sections.append(False)
        else:
            sections[-1] = True
    hierarchical = (bool(sections) and sum(sections) * 2 > len(sections)
                    and sum(length >= 80 for length in paragraph_lengths) * 2 > len(paragraph_lengths))
    major = minor = 0
    for index, (number, (level, title)) in enumerate(ordered, 1):
        if not hierarchical:
            level, ordinal = 2, str(index)
        elif level == 2 or not major:
            major += 1
            minor = 0
            level, ordinal = 2, chinese_ordinal(major)
        else:
            minor += 1
            ordinal = str(minor)
        title = re.sub(r"^(?:[0-9]+|[一二三四五六七八九十百千万零]+)、\s*", "", title) or title
        lines[number - 1] = f"{'#' * level} {ordinal}、{title}\n\n" + lines[number - 1]
    return "".join(lines)


def process(doc):
    task = doc["task"]
    starting_version = doc.get("version", 0)
    results, errors = [], {}
    try:
        if task["operation"] == "review":
            doc.setdefault("source_view", source_view(doc))
            reference = ""
            if task.get("reference_id"):
                source = get(task["reference_id"])
                if not source or source["version"] != task["reference_version"]:
                    raise asr.ServiceError("参考文章已有变动，请重新选择后纠错。")
                reference = source["body"]
            original, previous = doc["body"], doc["review"]

            def report(done, total):
                doc["progress"] = {"done": done, "total": total}
                with jobs.transaction() as db:
                    save(db, doc)

            corrected, audit = review_text(original, task["settings"], reference,
                                           decided_terms(previous), progress=report)
            if corrected != original:
                doc.pop("lake", None)
            doc.update(body=corrected, version=doc["version"] + 1,
                       review=carry_decisions(previous, audit, original, corrected))
        elif task["operation"] in ("split", "structure"):
            import document_versions
            view = task["view"]
            source = view == source_view(doc)
            if source:
                original = doc["body"]
            else:
                with closing(jobs.connection()) as db:
                    entry = document_versions.status(db, doc, view)
                if entry.get("revision") != task["revision"]:
                    raise asr.ServiceError("文稿版本已更新，请重新操作。")
                original = entry["body"]
            prompts = preferences().get("workflow_prompts", {})
            source_language = LANGUAGES.get(source_view(doc), "原文语言")
            formatted = (extract_structure(original, prompts, source_language)
                         if task["operation"] == "structure"
                         else split_paragraphs(original, prompts, source_language))
            if source and formatted != original:
                doc.setdefault("source_view", view)
                doc.update(body=formatted, version=doc["version"] + 1)
                doc.pop("lake", None)
                for edit in doc["review"]:
                    if edit["status"] == "pending":
                        edit["status"] = "stale"
        else:
            results, errors = organize(doc, task)
    except asr.ServiceError as exc:
        errors[task["operation"]] = str(exc)
    with jobs.transaction() as db:
        if task["operation"] in ("split", "structure") and not errors and formatted != original:
            if source:
                document_versions.enqueue(db, doc)
            else:
                document_versions.save_edit(db, doc["id"], view, formatted, entry["title"], "", entry["revision"])
        for item in results:
            child = create(db, item["title"][:160], item["body"], origin=doc["id"], format_name=item["kind"])
            doc["children"].append({"id": child["id"], "title": child["title"], "kind": child["kind"]})
        doc.pop("progress", None)
        doc["state"] = "idle"
        doc["errors"] = errors
        doc["last_operation"] = task["operation"]
        if task["operation"] == "organize":
            doc["version"] += 1
        doc.pop("task", None)
        save(db, doc)
        if doc.get("version", 0) != starting_version:
            record_history(db, doc)
