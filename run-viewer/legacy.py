"""Record shapes of runs from before the REPL was removed (2026-10-24), read into today's shapes so the rest of the reader knows only those.

Those runs called `repl_eval`, which reads as a tool call with its code and its report as the result, and `view_image`, which reads as
a look alone. Their model calls named the images they sent `frameBlobs`.
"""

import json
from typing import Any


def shown_only(call: dict) -> bool:
    """`view_image` only showed the model an image."""
    return call["name"] == "view_image"


def ok(call: dict, result: dict, text: str) -> bool:
    """A tool call failed when its result is an error; a `repl_eval` also failed when its JSON report says it was not ok."""
    if result["isError"]:
        return False
    if call["name"] != "repl_eval":
        return True
    try:
        report = json.loads(text)
    except json.JSONDecodeError:
        return True
    return not (isinstance(report, dict) and report.get("ok") is False)


def image_blobs(attrs: dict[str, Any]) -> list[str]:
    return attrs.get("imageBlobs", attrs.get("frameBlobs", []))
