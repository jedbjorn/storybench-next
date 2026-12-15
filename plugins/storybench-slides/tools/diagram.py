"""Diagrams from a few lines of data, drawn in the deck's own classes so they take the brand's colours and
fonts and build stage by stage. A deck that needs a drawing of its own uses an SVG file instead; these
cover the shapes most talks need.

    {"kind": "flow",     "nodes": [{"label": "Capture", "sub": "Email, meetings", "kicker": "01"}, ...]}
    {"kind": "layers",   "items": [{"label": "Data", "sub": "One structured store"}, ...]}   first item at the bottom
    {"kind": "hub",      "center": {"label": "The project", "sub": "..."}, "items": [{"label": "Contacts"}, ...]}
    {"kind": "timeline", "points": [{"label": "Where we were", "sub": "..."}, ...], "goal": "What should we do?"}

Every part carries data-step (its place in the build): by default one step per node, item or point, in
order; give "step": n on a part to group several into one stage. "\\n" in a label starts a new line.
`wide` is the long format of a story slide (1200x460); otherwise the diagram is drawn 800x520 to sit
beside copy.

    python diagram.py spec.json out.svg [--wide]       to look at one on its own
"""
import html
import json
import math
import sys

KINDS = ("flow", "layers", "hub", "timeline")


def text(x, y, label, cls, anchor="middle", line=1.3, size=19):
    lines = str(label).split("\n")
    y -= (len(lines) - 1) * size * line / 2
    spans = "".join(f'<tspan x="{x:.1f}" dy="{0 if i == 0 else size * line:.1f}">{html.escape(part)}</tspan>'
                    for i, part in enumerate(lines))
    return f'<text class="{cls}" x="{x:.1f}" y="{y:.1f}" text-anchor="{anchor}" dominant-baseline="middle">{spans}</text>'


def arrow(x1, y1, x2, y2, cls="d-second"):
    angle = math.atan2(y2 - y1, x2 - x1)
    head = [(x2 - 9 * math.cos(angle - s), y2 - 9 * math.sin(angle - s)) for s in (0.45, -0.45)]
    return (f'<path class="{cls} draw" d="M{x1:.1f} {y1:.1f} L{x2:.1f} {y2:.1f}"/>'
            f'<path class="{cls} draw" d="M{head[0][0]:.1f} {head[0][1]:.1f} L{x2:.1f} {y2:.1f} L{head[1][0]:.1f} {head[1][1]:.1f}"/>')


def step_of(part, default):
    return int(part.get("step", default))


def flow(spec, wide):
    nodes = spec["nodes"]
    n, out = len(nodes), []
    width, height = (1200, 460) if wide else (800, 520)
    if wide:
        gap = 60 if n > 3 else 84
        w = min(310, (width - 30 - (n - 1) * gap) / n)
        h, x0, y = 230, (width - (n * w + (n - 1) * gap)) / 2, (height - 230) / 2
        boxes = [(x0 + i * (w + gap), y, w, h) for i in range(n)]
    else:
        gap = 34
        h = min(110, (height - 20 - (n - 1) * gap) / n)
        w, y0 = 470, (height - (n * h + (n - 1) * gap)) / 2
        boxes = [((width - w) / 2, y0 + i * (h + gap), w, h) for i in range(n)]
    for i, (node, (x, y, w, h)) in enumerate(zip(nodes, boxes)):
        parts = []
        if i:
            px, py, pw, ph = boxes[i - 1]
            parts.append(arrow(px + pw + 10, py + ph / 2, x - 10, y + h / 2) if wide
                         else arrow(px + pw / 2, py + ph + 6, x + w / 2, y - 6))
        parts.append(f'<rect class="d-fill" x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="5"/>')
        parts.append(f'<rect class="d-line draw" x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="5"/>')
        cx, cy = x + w / 2, y + h / 2
        if node.get("kicker"):
            parts.append(text(x + 18, y + 24, node["kicker"], "d-caption", "start", size=12.5))
        has_sub = bool(node.get("sub"))
        parts.append(text(cx, cy - (13 if has_sub else 0) + (6 if node.get("kicker") else 0), node["label"], "d-label"))
        if has_sub:
            lines = str(node["label"]).count("\n")
            parts.append(text(cx, cy + 18 + lines * 10 + (6 if node.get("kicker") else 0), node["sub"], "d-small", size=15))
        out.append(f'<g data-step="{step_of(node, i + 1)}">{"".join(parts)}</g>')
    return width, height, "".join(out)


def layers(spec, wide):
    items = spec["items"]
    n, out = len(items), []
    width, height = (1200, 460) if wide else (800, 520)
    gap = 14
    h = min(96, (height - 30 - (n - 1) * gap) / n)
    y0 = (height + n * h + (n - 1) * gap) / 2          # the first item is the bottom layer
    inset = 46 if wide else 30
    for i, item in enumerate(items):
        x, w = 20 + i * inset, width - 40 - 2 * i * inset
        y = y0 - (i + 1) * h - i * gap
        parts = [f'<rect class="d-fill" x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="4"/>',
                 f'<rect class="{"d-accent" if item.get("accent") else "d-line"} draw" x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="4"/>']
        if item.get("sub"):
            parts.append(text(x + 26, y + h / 2, item["label"], "d-label", "start"))
            parts.append(text(x + w - 26, y + h / 2, item["sub"], "d-small", "end", size=15))
        else:
            parts.append(text(x + w / 2, y + h / 2, item["label"], "d-label"))
        out.append(f'<g data-step="{step_of(item, i + 1)}">{"".join(parts)}</g>')
    return width, height, "".join(out)


def hub(spec, wide):
    items, center = spec["items"], spec["center"]
    n, out = len(items), []
    width, height = (1200, 460) if wide else (800, 520)
    cx, cy = width / 2, height / 2
    rx, ry, r = (400, 168, 78) if wide else (250, 190, 84)
    core = [f'<circle class="d-fill" cx="{cx}" cy="{cy}" r="{r}"/>', f'<circle class="d-accent draw" cx="{cx}" cy="{cy}" r="{r}"/>',
            text(cx, cy - (11 if center.get("sub") else 0), center["label"], "d-label")]
    if center.get("sub"):
        core.append(text(cx, cy + 16, center["sub"], "d-small", size=15))
    out.append(f'<g data-step="{step_of(center, 1)}">{"".join(core)}</g>')
    for i, item in enumerate(items):
        angle = -math.pi / 2 + (i + (0.5 if wide else 0)) * 2 * math.pi / n
        x, y = cx + rx * math.cos(angle), cy + ry * math.sin(angle)
        sx, sy = cx + (r + 8) * math.cos(angle), cy + (r + 8) * math.sin(angle)
        ex, ey = x - 14 * math.cos(angle), y - 14 * math.sin(angle)
        side = "start" if x > cx + 20 else "end" if x < cx - 20 else "middle"
        lx = x + (16 if side == "start" else -16 if side == "end" else 0)
        ly = y + (0 if side != "middle" else (-24 if y < cy else 24))
        parts = [f'<path class="d-fine draw" d="M{sx:.1f} {sy:.1f} L{ex:.1f} {ey:.1f}"/>',
                 f'<circle class="d-fill-second" cx="{x:.1f}" cy="{y:.1f}" r="6"/>',
                 text(lx, ly - (9 if item.get("sub") and side != "middle" else 0), item["label"], "d-label", side)]
        if item.get("sub"):
            parts.append(text(lx, ly + (12 if side != "middle" else (20 if y > cy else -20)), item["sub"], "d-small", side, size=15))
        out.append(f'<g data-step="{step_of(item, 2)}">{"".join(parts)}</g>')
    return width, height, "".join(out)


def timeline(spec, wide):
    points = spec["points"]
    n, out = len(points), []
    width, height = (1200, 460) if wide else (800, 520)
    left, right, low, high = 90, width - (250 if spec.get("goal") else 90), height - 120, 120
    places = []
    for i in range(n):
        share = i / max(1, n - 1)
        places.append((left + (right - left) * share, low - (low - high) * share ** 1.35))
    out.append(f'<path class="d-guide" d="M{left - 50} {low + 46} H{width - 40}"/>')
    for i, (point, (x, y)) in enumerate(zip(points, places)):
        parts = []
        if i:
            px, py = places[i - 1]
            mid = (px + x) / 2
            parts.append(f'<path class="d-line draw" d="M{px:.1f} {py:.1f} C{mid:.1f} {py:.1f} {mid:.1f} {y:.1f} {x:.1f} {y:.1f}"/>')
        parts.append(f'<path class="d-guide" d="M{x:.1f} {y + 12:.1f} V{low + 46}"/>')
        parts.append(f'<circle class="d-fill" cx="{x:.1f}" cy="{y:.1f}" r="9"/><circle class="d-accent draw" cx="{x:.1f}" cy="{y:.1f}" r="9"/>')
        parts.append(text(x, y - 34 - (10 if "\n" in str(point["label"]) else 0), point["label"], "d-label"))
        if point.get("sub"):
            parts.append(text(x, low + 70, point["sub"], "d-small", size=15))
        out.append(f'<g data-step="{step_of(point, i + 1)}">{"".join(parts)}</g>')
    if spec.get("goal"):
        x, y = places[-1]
        gx, gy = width - 150, max(70, y - 40)
        out.append(f'<g data-step="{int(spec.get("goal_step", n))}">{arrow(x + 16, y - 6, gx - 70, gy + 10)}'
                   f'{text(gx + 10, gy, spec["goal"], "d-label")}</g>')
    return width, height, "".join(out)


def render(spec, wide=False, ident="diagram", title="", description=""):
    """(svg markup, number of stages, "width/height"). Raises ValueError with what is wrong in the spec."""
    kind = spec.get("kind")
    if kind not in KINDS:
        raise ValueError(f"diagram kind is {kind!r}, expected one of {', '.join(KINDS)}")
    try:
        width, height, body = globals()[kind](spec, wide)
    except KeyError as err:
        raise ValueError(f"a {kind} diagram needs {err.args[0]!r}") from None
    stages = max((int(part) for part in __import__("re").findall(r'data-step="(\d+)"', body)), default=1)
    head = (f'<title id="{ident}-t">{html.escape(title)}</title>' if title else "") + (
        f'<desc id="{ident}-d">{html.escape(description)}</desc>' if description else "")
    labelled = f' aria-labelledby="{ident}-t {ident}-d"' if title and description else ""
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" role="img"{labelled}>{head}{body}</svg>',
            stages, f"{width}/{height}")


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes and files default to a narrower code page
    if len(sys.argv) < 3:
        raise SystemExit(__doc__)
    with open(sys.argv[1], encoding="utf-8") as handle:
        markup, count, _ = render(json.load(handle), "--wide" in sys.argv)
    with open(sys.argv[2], "w", encoding="utf-8") as handle:
        handle.write(markup)
    print(f"{sys.argv[2]}: {count} stages")
