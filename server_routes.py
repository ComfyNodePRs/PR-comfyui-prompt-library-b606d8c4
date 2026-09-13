import json
import os
import re
from pathlib import Path
from typing import Any

from aiohttp import web

from server import PromptServer


ROOT = Path(__file__).resolve().parent / "templates"

MAX_TEMPLATE_BYTES = 2 * 1024 * 1024
NAME_RE = re.compile(r"^[^\\/:*?\"<>|]+$")


def _ensure_root():
    ROOT.mkdir(parents=True, exist_ok=True)


def _safe_relative(raw: str, *, allow_empty: bool = False) -> Path:
    raw = str(raw or "").replace("\\", "/").strip()
    if not raw and allow_empty:
        return Path("")
    if not raw or raw.startswith("/") or ".." in Path(raw).parts:
        raise web.HTTPBadRequest(text="Invalid path")
    p = Path(raw)
    if p.suffix.lower() != ".json" and p.name.endswith(".json") is False:
        # Files are always JSON templates. Directories are handled separately.
        pass
    return p


def _inside_root(rel: Path) -> Path:
    target = (ROOT / rel).resolve()
    root = ROOT.resolve()
    try:
        target.relative_to(root)
    except ValueError as exc:
        raise web.HTTPBadRequest(text="Path escapes library root") from exc
    return target


def _validate_name(name: str):
    name = str(name or "").strip()
    if not name or name in {".", ".."} or not NAME_RE.match(name):
        raise web.HTTPBadRequest(text="Invalid name")
    return name


def _tree_node(path: Path):
    node = {
        "name": path.name,
        "type": "folder" if path.is_dir() else "file",
        "path": path.relative_to(ROOT).as_posix(),
    }
    if path.is_dir():
        children = []
        for child in sorted(path.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())):
            if child.name.startswith("."):
                continue
            if child.is_file() and child.suffix.lower() != ".json":
                continue
            children.append(_tree_node(child))
        node["children"] = children
    return node


def _normalize_lines(lines: Any):
    if not isinstance(lines, list):
        lines = []
    out = []
    for item in lines:
        if not isinstance(item, dict):
            continue
        if str(item.get("kind", "line")) == "group":
            out.append({
                "kind": "group",
                "name": str(item.get("name", "Group")).strip() or "Group",
                "enabled": bool(item.get("enabled", True)),
                "collapsed": bool(item.get("collapsed", False)),
            })
            continue
        try:
            weight = round(float(item.get("weight", 1.0)), 1)
        except (TypeError, ValueError):
            weight = 1.0
        out.append({
            "kind": "line",
            "text": str(item.get("text", "")),
            "enabled": bool(item.get("enabled", True)),
            "weight": min(3.0, max(0.1, weight)),
        })
    return out


def _normalize_template(payload: Any):
    if not isinstance(payload, dict):
        raise web.HTTPBadRequest(text="Template must be an object")
    return {
        "version": 2,
        "separator": payload.get("separator", "\n") if payload.get("separator", "\n") in [", ", ",", " ", "\\n", ""] else "\n",
        "lines": _normalize_lines(payload.get("lines", [])),
    }


async def tree(request):
    _ensure_root()
    return web.json_response(_tree_node(ROOT))


async def search_templates(request):
    _ensure_root()
    query = str(request.query.get("q", "")).strip().lower()
    if not query:
        return web.json_response({"results": []})

    results = []
    for target in ROOT.rglob("*.json"):
        if not target.is_file():
            continue
        rel = target.relative_to(ROOT).as_posix()
        if target.name.startswith("."):
            continue
        haystack = rel.lower()
        try:
            if query not in haystack:
                data = json.loads(target.read_text(encoding="utf-8"))
                for line in data.get("lines", []) if isinstance(data, dict) else []:
                    if isinstance(line, dict) and query in str(line.get("text", "")).lower():
                        haystack = query
                        break
        except Exception:
            continue
        if query in haystack:
            results.append({"path": rel, "name": target.name, "type": "file"})

    results.sort(key=lambda item: item["path"].lower())
    return web.json_response({"results": results})


async def load_template(request):
    _ensure_root()
    rel = _safe_relative(request.query.get("path", ""))
    if rel.suffix.lower() != ".json":
        raise web.HTTPBadRequest(text="Template path must end with .json")
    target = _inside_root(rel)
    if not target.is_file():
        raise web.HTTPNotFound(text="Template not found")
    if target.stat().st_size > MAX_TEMPLATE_BYTES:
        raise web.HTTPRequestEntityTooLarge(max_size=MAX_TEMPLATE_BYTES, actual_size=target.stat().st_size)
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except Exception as exc:
        raise web.HTTPBadRequest(text=f"Invalid template JSON: {exc}") from exc
    return web.json_response({"path": rel.as_posix(), "template": _normalize_template(data)})


def _resolve_separator_value(value: Any) -> str:
    return "\n" if value in ("\\n", "\n") else str(value if value is not None else "\n")


def _render_template_prompt(template: dict) -> str:
    chunks = []
    separator = _resolve_separator_value(template.get("separator", "\n"))
    group_enabled = True
    for item in template.get("lines", []):
        if item.get("kind", "line") == "group":
            group_enabled = bool(item.get("enabled", True))
            continue
        text = str(item.get("text", "")).strip()
        if not text or not bool(item.get("enabled", True)) or not group_enabled:
            continue
        try:
            weight = round(float(item.get("weight", 1.0)), 1)
        except (TypeError, ValueError):
            weight = 1.0
        if abs(weight - 1.0) < 1e-6:
            chunks.append(text)
        else:
            chunks.append(f"({text}:{weight:.1f})")
    return separator.join(chunks)


def _write_template_pair(target: Path, template: dict):
    raw_json = json.dumps(template, ensure_ascii=False, indent=2) + "\n"
    raw_txt = _render_template_prompt(template)
    json_bytes = raw_json.encode("utf-8")
    txt_bytes = raw_txt.encode("utf-8")
    if len(json_bytes) > MAX_TEMPLATE_BYTES:
        raise web.HTTPRequestEntityTooLarge(max_size=MAX_TEMPLATE_BYTES, actual_size=len(json_bytes))
    json_tmp = target.with_name(target.name + ".tmp")
    txt_target = target.with_suffix(".txt")
    txt_tmp = txt_target.with_name(txt_target.name + ".tmp")
    old_json = target.read_bytes() if target.exists() else None
    old_txt = txt_target.read_bytes() if txt_target.exists() else None
    try:
        json_tmp.write_bytes(json_bytes)
        txt_tmp.write_bytes(txt_bytes)
        os.replace(json_tmp, target)
        try:
            os.replace(txt_tmp, txt_target)
        except Exception:
            if old_json is None:
                target.unlink(missing_ok=True)
            else:
                target.write_bytes(old_json)
            raise
    finally:
        json_tmp.unlink(missing_ok=True)
        txt_tmp.unlink(missing_ok=True)


async def save_template(request):
    _ensure_root()
    payload = await request.json()
    rel = _safe_relative(payload.get("path"))
    if rel.suffix.lower() != ".json":
        raise web.HTTPBadRequest(text="Template path must end with .json")
    target = _inside_root(rel)
    target.parent.mkdir(parents=True, exist_ok=True)
    template = _normalize_template(payload.get("template", {}))
    _write_template_pair(target, template)
    return web.json_response({"ok": True, "path": rel.as_posix(), "txt_path": target.with_suffix(".txt").relative_to(ROOT).as_posix()})


async def create_folder(request):
    _ensure_root()
    payload = await request.json()
    parent = _safe_relative(payload.get("parent", ""), allow_empty=True)
    name = _validate_name(payload.get("name"))
    target = _inside_root(parent / name)
    if target.exists():
        raise web.HTTPConflict(text="Folder already exists")
    target.mkdir(parents=True)
    return web.json_response({"ok": True, "path": target.relative_to(ROOT).as_posix()})


async def create_template(request):
    _ensure_root()
    payload = await request.json()
    parent = _safe_relative(payload.get("parent", ""), allow_empty=True)
    name = _validate_name(payload.get("name"))
    if not name.lower().endswith(".json"):
        name += ".json"
    target = _inside_root(parent / name)
    if target.exists():
        raise web.HTTPConflict(text="Template already exists")
    target.parent.mkdir(parents=True, exist_ok=True)
    template = _normalize_template(payload.get("template", {"lines": []}))
    _write_template_pair(target, template)
    return web.json_response({"ok": True, "path": target.relative_to(ROOT).as_posix(), "txt_path": target.with_suffix(".txt").relative_to(ROOT).as_posix()})


async def rename_entry(request):
    _ensure_root()
    payload = await request.json()
    rel = _safe_relative(payload.get("path"))
    new_name = _validate_name(payload.get("new_name"))
    src = _inside_root(rel)
    if not src.exists():
        raise web.HTTPNotFound(text="Entry not found")
    dst = _inside_root(rel.parent / new_name)
    if src.is_file() and dst.suffix.lower() != ".json":
        dst = dst.with_suffix(".json")
    if dst.exists() or (src.is_file() and dst.with_suffix(".txt").exists()):
        raise web.HTTPConflict(text="Destination already exists")
    if src.is_file():
        txt_src = src.with_suffix(".txt")
        txt_dst = dst.with_suffix(".txt")
        src.rename(dst)
        if txt_src.exists():
            txt_src.rename(txt_dst)
    else:
        src.rename(dst)
    return web.json_response({"ok": True, "path": dst.relative_to(ROOT).as_posix()})


async def delete_entry(request):
    _ensure_root()
    payload = await request.json()
    rel = _safe_relative(payload.get("path"))
    target = _inside_root(rel)
    if not target.exists():
        raise web.HTTPNotFound(text="Entry not found")
    if target.resolve() == ROOT.resolve():
        raise web.HTTPBadRequest(text="Cannot delete library root")
    if target.is_dir():
        # Refuse non-empty deletion to avoid accidental library loss.
        if any(target.iterdir()):
            raise web.HTTPConflict(text="Folder is not empty")
        target.rmdir()
    else:
        target.unlink()
        target.with_suffix(".txt").unlink(missing_ok=True)
    return web.json_response({"ok": True})


def register_routes():
    if getattr(PromptServer.instance, "_prompt_library_routes_registered", False):
        return
    PromptServer.instance._prompt_library_routes_registered = True
    _ensure_root()
    PromptServer.instance.routes.get("/prompt_library/tree")(tree)
    PromptServer.instance.routes.get("/prompt_library/search")(search_templates)
    PromptServer.instance.routes.get("/prompt_library/template")(load_template)
    PromptServer.instance.routes.post("/prompt_library/template")(save_template)
    PromptServer.instance.routes.post("/prompt_library/folder")(create_folder)
    PromptServer.instance.routes.post("/prompt_library/create")(create_template)
    PromptServer.instance.routes.post("/prompt_library/rename")(rename_entry)
    PromptServer.instance.routes.post("/prompt_library/delete")(delete_entry)
