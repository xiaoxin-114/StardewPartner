from pathlib import Path

PROMPT_DIR = Path(__file__).with_name("prompts")


def load_prompt(name: str) -> str:
    path = PROMPT_DIR / f"{name}.txt"
    text = path.read_text(encoding="utf-8-sig").strip()
    if not text:
        raise ValueError(f"提示词文件为空：{path}")
    return text


def load_prompts() -> dict[str, str]:
    return {name: load_prompt(name) for name in ("chat", "tool_limit", "summary", "proactive", "judge")}
