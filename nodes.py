import json
from typing import Any


DEFAULT_STATE = {
    "path": "",
    "separator": "\n",
    "input_count": 1,
    "lines": [
        {"kind": "line", "text": "masterpiece", "enabled": True, "weight": 1.0},
    ],
}


def _normalize_state(value: Any) -> dict:
    state = None
    if isinstance(value, str):
        try:
            state = json.loads(value)
        except Exception:
            state = None
    elif isinstance(value, dict):
        state = value

    if not isinstance(state, dict):
        state = dict(DEFAULT_STATE)

    raw_lines = state.get("lines")
    if not isinstance(raw_lines, list):
        raw_lines = []

    normalized_lines = []
    for item in raw_lines:
        if not isinstance(item, dict):
            continue
        if str(item.get("kind", "line")) == "group":
            name = str(item.get("name", "Group")).strip() or "Group"
            normalized_lines.append({
                "kind": "group",
                "name": name,
                "enabled": bool(item.get("enabled", True)),
                "collapsed": bool(item.get("collapsed", False)),
            })
            continue
        text = str(item.get("text", "")).strip()
        enabled = bool(item.get("enabled", True))
        try:
            weight = round(float(item.get("weight", 1.0)), 1)
        except (TypeError, ValueError):
            weight = 1.0
        weight = min(3.0, max(0.1, weight))
        normalized_lines.append({
            "kind": "line",
            "text": text,
            "enabled": enabled,
            "weight": weight,
        })

    separator = state.get("separator", "\n")
    if separator not in [", ", ",", " ", "\\n", ""]:
        separator = "\n"

    try:
        input_count = int(state.get("input_count", 1))
    except (TypeError, ValueError):
        input_count = 1
    input_count = min(16, max(1, input_count))

    return {
        "path": str(state.get("path", "")),
        "separator": separator,
        "input_count": input_count,
        "lines": normalized_lines,
    }


def _resolve_separator(value: Any) -> str:
    return "\n" if value in ("\\n", "\n") else str(value if value is not None else ", ")


def _render_prompt(state: dict) -> str:
    chunks = []
    separator = _resolve_separator(state.get("separator", "\n"))
    group_enabled = True

    for item in state.get("lines", []):
        if item.get("kind", "line") == "group":
            group_enabled = bool(item.get("enabled", True))
            continue
        text = str(item.get("text", "")).strip()
        if not text or not bool(item.get("enabled", True)) or not group_enabled:
            continue
        weight = round(float(item.get("weight", 1.0)), 1)
        if abs(weight - 1.0) < 1e-6:
            chunks.append(text)
        else:
            chunks.append(f"({text}:{weight:.1f})")

    return separator.join(chunks)


class PromptLibrary:
    """Prompt template editor backed by a local JSON template library."""

    CATEGORY = "Prompt Library"
    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("prompt",)
    FUNCTION = "render"
    DESCRIPTION = (
        "Edit a prompt as weighted, toggleable lines and groups, and save/load reusable templates "
        "from the Prompt Library folder. The optional text inputs are prepended to the edited prompt."
    )

    @classmethod
    def INPUT_TYPES(cls):
        default = json.dumps(DEFAULT_STATE, ensure_ascii=False)
        return {
            "required": {
                "prompt_state": ("STRING", {"default": default, "multiline": False}),
            },
            "optional": {
                "text_in": ("STRING", {"default": "", "forceInput": True}),
            }
        }

    def render(self, prompt_state: str, text_in: str = "", **kwargs):
        state = _normalize_state(prompt_state)
        own_prompt = _render_prompt(state)

        parts = []
        inputs = [("text_in", text_in)] + list(kwargs.items())

        def input_order(item):
            import re
            m = re.fullmatch(r"text_in(?:_(\d+))?", item[0])
            return 1 if not m else (1 if m.group(1) is None else int(m.group(1)))

        for name, value in sorted(inputs, key=input_order):
            if value is None:
                continue
            text = str(value).strip()
            if text:
                parts.append(text)

        if own_prompt:
            parts.append(own_prompt)

        separator = _resolve_separator(state.get("separator", "\n"))
        return (separator.join(parts),)


NODE_CLASS_MAPPINGS = {
    "PromptLibrary": PromptLibrary,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "PromptLibrary": "Prompt Library",
}
