"""Private, sequential stdio channel owned by this one desktop tool invocation.

No URL, key, bearer, or choice of provider is accepted from the engine.
The desktop owns the catalog, account binding and per-run request limits.
"""
import base64
from io import BytesIO
import json
import re
import sys

_channel = None
_limits = {}


def active():
    return _channel is not None


def start(output):
    global _channel, _limits
    _limits = json.loads(sys.stdin.readline())
    _limits["output"] = output
    _channel = sys.stdout
    # Reserve stdout for frames. Progress and third-party notices are not protocol.
    sys.stdout = sys.stderr
    return _limits["content"], _limits["caption"]


def _send(frame):
    print(json.dumps(frame, ensure_ascii=False, separators=(",", ":")), file=_channel, flush=True)


def _request(**frame):
    _send(frame)
    # EOF or a broken frame ends the call. A paid operation must never be replayed.
    reply = json.loads(sys.stdin.readline())["value"]
    if not isinstance(reply, str) or not reply.strip():
        raise ValueError("Empty cloud response")
    return reply


def checkpoint(data, encoded):
    """Publish each complete paid draft before the next call can fail."""
    from pathlib import Path
    from tempfile import NamedTemporaryFile
    from PIL import Image

    index = int(data["filename"].removeprefix("skill_candidate_"))
    target = Path(_limits["output"]).resolve().with_name(f"draft_{index}.png")
    with Image.open(BytesIO(base64.b64decode(encoded, validate=True))) as image:
        image.load()
        with NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
            pending = Path(tmp.name)
            try:
                image.save(tmp, format="PNG")
                tmp.close()
                pending.replace(target)
            finally:
                tmp.close()
                pending.unlink(missing_ok=True)


def finish(saved):
    _send({"kind": "done", "saved": saved})


def max_refs():
    return min(4, _limits["max_refs"])


def _budget():
    # Approximate only. Bound reference material, never truncate the user's input.
    return min(48000, max(2048, (_limits["context"] - _limits["max_output"]) * 2))


def shortlist(pool, content, caption):
    """Locally rank the large benchmark before the model chooses the examples."""
    def words(value):
        return set(re.findall(r"[a-z0-9]{3,}|[\u3400-\u9fff]", value.lower()))

    query = words(content + " " + caption)
    ranked = sorted(pool, key=lambda v: len(query & words(str(v["content"]) + " " + v["visual_intent"])), reverse=True)
    size = min(36, max(10, (_budget() - len(content) - len(caption) - 3500) // 600))
    length = min(380, max(30, (_budget() - len(content) - len(caption) - 3500) // size - 220))
    return [dict(v, visual_intent=v["visual_intent"][:120], content=str(v["content"])[:length]) for v in ranked[:size]]


def planner_examples(examples, data):
    available = _budget() - len(str(data["content"])) - len(data["visual_intent"]) - 2200
    length = min(1600, max(40, available // max(1, len(examples)) - 240))
    return [dict(v, visual_intent=v["visual_intent"][:140], content=str(v["content"])[:length]) for v in examples]


def style_excerpt(guide, description, data):
    available = _budget() - len(description) - len(str(data["content"])) - len(data["visual_intent"]) - 2400
    return guide[:max(400, available)]


def critique_prompt(task):
    return (
        f"Review the {task} specification against the source and caption. "
        "You have text only. Check factual accuracy, data, labels, layout and any plot code or rendering failure. "
        "Do not claim to see pixels. Return only JSON with string fields critic_suggestions and revised_description. "
        "Give the full corrected specification, or set both fields to 'No changes needed.' if correct."
    )


def text(contents, system):
    if any(item["type"] != "text" for item in contents):
        raise ValueError("Account text models require text-only input")
    prompt = "\n".join(item["text"] for item in contents)
    if _limits["max_output"] <= 1024:
        system += "\nBe concise. Fit the complete answer within the output limit, without a preamble."
    return _request(kind="text", system=system, prompt=prompt)


def reference(encoded):
    """Normalize benchmark and previous-round images before Core enforces v2 limits."""
    from PIL import Image
    with Image.open(BytesIO(base64.b64decode(encoded, validate=True))) as image:
        image.thumbnail((1536, 1536))
        buf = BytesIO()
        image.convert("RGB").save(buf, "JPEG", quality=88)
        return base64.b64encode(buf.getvalue()).decode("ascii")


def image(data, prompt, aspect):
    refs = data.get("style_references", [])
    if "current_critic_round" in data and max_refs():
        index = data["current_critic_round"]
        prefix = f"target_diagram_critic_desc{index - 1}" if index else "target_diagram_stylist_desc0"
        previous = data.get(prefix + "_base64_jpg") or data["target_diagram_desc0_base64_jpg"]
        refs = [reference(previous)]
        prompt = "Revise this diagram to match the corrected specification. " + prompt
    elif refs:
        prompt = "Use the examples only as style references. Do not copy their labels or subject. " + prompt
    return _request(kind="image", prompt=f"Compose a {aspect} layout. {prompt}", references=refs)
