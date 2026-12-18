import json
import math
import re

import torch
import torch.nn.functional as F

from comfy_api.latest import ComfyExtension, io, ui

from .local_edit import BoxEditorCrop, LocalCrop, LocalStitch


ACTIONS = {"move", "resize", "remove", "change", "add", "transfer", "replace", "recolor", "text", "protect"}
DONOR_SLOTS = (2, 3, 4, 5)
PRESERVE_CONTENT = (
    "Keep everything outside the edited regions of image 1 unchanged, "
    "including the subject's identity, pose, other objects, and background."
)
PRESERVE_FOREGROUND = (
    "Keep the foreground subject's identity, pose, expression, and all unedited foreground details of image 1 unchanged."
)
TRANSFER_TYPES = {"object", "clothing", "hair", "face", "background", "texture", "style"}
STYLE_FOCUS = {
    "overall": "visual style, including medium, palette, lighting and surface treatment",
    "palette": "color palette and tonal grading only, keeping the original lighting and texture",
    "lighting": "lighting direction, contrast and atmosphere only, keeping the original materials and rendering medium",
    "texture": "brushwork, line quality and surface texture only, keeping the original palette and lighting",
}
BACKGROUND_KEYWORDS = ("background", "backdrop", "scenery", "setting", "environment")
HAIR_KEYWORDS = ("hair", "hairstyle", "haircut", "braid", "ponytail", "bangs", "curls", "wig")
FULL_FRAME_BOX = (0.0, 0.0, 1.0, 1.0)
PRESERVE_STYLE = "Keep the framing, lighting, color grading, and visual style of image 1 unchanged."
PRESERVE_SCENE = "Keep the rest of image 1 unchanged, including its framing, lighting, and style."
DETERMINERS = ("the ", "a ", "an ", "this ", "that ", "these ", "those ", "her ", "his ", "their ", "my ", "its ", "our ", "your ")
MIN_CROP_LONG_EDGE = 512
MAX_CROP_LONG_EDGE = 1024


def read_box(value):
    if not isinstance(value, dict):
        return None
    try:
        x, y, width, height = (float(value[key]) for key in ("x", "y", "w", "h"))
    except (KeyError, TypeError, ValueError, OverflowError):
        return None
    if not all(map(math.isfinite, (x, y, width, height))) or width <= 0 or height <= 0:
        return None
    left, top = max(0, x), max(0, y)
    right, bottom = min(1, x + width), min(1, y + height)
    if left < right and top < bottom:
        return left, top, right, bottom
    return None


def norm_bbox(box):
    left, top, right, bottom = box
    # Ideogram uses an inclusive 0–1000 coordinate range, [ymin, xmin, ymax, xmax].
    y1, x1, y2, x2 = (round(value * 1000) for value in (top, left, bottom, right))
    y1, x1 = min(y1, 999), min(x1, 999)
    return [y1, x1, max(y1 + 1, y2), max(x1 + 1, x2)]


def layout_element(box, description):
    return {"type": "obj", "bbox": norm_bbox(box), "desc": description}


def text_field(value):
    return value.strip() if isinstance(value, str) else ""


def ensure_sentence(text):
    cleaned = text.strip()
    if not cleaned:
        return ""
    return cleaned if cleaned[-1] in ".!?" else f"{cleaned}."


def with_article(name):
    cleaned = text_field(name)
    if not cleaned:
        return "the subject"
    lowered = cleaned.lower()
    if lowered.startswith(DETERMINERS):
        return cleaned
    return f"the {cleaned}"


def read_state(editor_state):
    state = json.loads(editor_state or "{}")
    if not isinstance(state, dict) or not isinstance(state.get("edits", []), list):
        raise ValueError("Box editor state must contain a list of edits.")
    return state


def transfer_type(edit):
    kind = edit.get("transfer_type")
    if isinstance(kind, str) and kind in TRANSFER_TYPES:
        return kind
    subject = text_field(edit.get("subject")).lower()
    description = text_field(edit.get("description")).lower()
    # Only infer intent from a named subject or the direct object of an edit verb.
    if not subject:
        match = re.match(r"^(?:swap|change|replace|transfer|copy|match|use)\s+(?:the\s+)?(\w+)", description)
        subject = match[1] if match else description if len(description.split()) == 1 else ""
    words = set(re.findall(r"\w+", subject))
    if words.intersection(HAIR_KEYWORDS):
        return "hair"
    if words.intersection(BACKGROUND_KEYWORDS):
        return "background"
    return "object"


def bounded(value, default, maximum):
    if not isinstance(value, (float, int)) or (isinstance(value, float) and not math.isfinite(value)):
        return default
    return min(maximum, max(0, round(value)))


def transfer_target_box(edit):
    target = read_box(edit.get("target"))
    if target is not None:
        return target
    if edit.get("action") == "transfer" and transfer_type(edit) == "background":
        return FULL_FRAME_BOX
    return None


def completed_transfer(edit):
    return edit.get("action") == "transfer" and read_box(edit.get("source")) is not None and transfer_target_box(edit) is not None


def base_edits(state):
    edits = [edit for edit in state.get("edits", []) if isinstance(edit, dict) and edit.get("enabled", True)]
    latest_transfer = next((edit for edit in reversed(edits) if completed_transfer(edit)), None)
    previous_direction = latest_transfer.get("image", 1) if latest_transfer else state.get("output_image", 1)
    if previous_direction != 2:
        return [edit for edit in edits if edit.get("image", 1) != 2]
    return [dict(edit, source=edit.get("target") or dict(x=0, y=0, w=1, h=1), target=edit["source"]) for edit in edits
            if edit.get("image") == 2 and completed_transfer(edit)]


def box_location(box):
    left, top, right, bottom = box
    horizontal = ("left", "center", "right")[min(2, int(1.5 * (left + right)))]
    vertical = ("upper", "middle", "lower")[min(2, int(1.5 * (top + bottom)))]
    return "center" if vertical == "middle" and horizontal == "center" else f"{vertical} {horizontal}"


def hair_location(target):
    left, top, right, bottom = target
    # Long hair can extend below the face. Anchor the instruction near its roots.
    return box_location((left, top, right, top + (bottom - top) * 0.25))


def pixel_bounds(box, width, height):
    left, top, right, bottom = box
    return math.floor(left * width), math.floor(top * height), math.ceil(right * width), math.ceil(bottom * height)


def snap_multiple(value, multiple=32, minimum=64):
    return max(minimum, round(value / multiple) * multiple)


def crop_plan(width, height, boxes, padding):
    union = (
        min(box[0] for box in boxes),
        min(box[1] for box in boxes),
        max(box[2] for box in boxes),
        max(box[3] for box in boxes),
    )

    x1, y1, x2, y2 = pixel_bounds(union, width, height)
    pad_x = max(0 if padding == 0 else 8, round((x2 - x1) * padding / 100))
    pad_y = max(0 if padding == 0 else 8, round((y2 - y1) * padding / 100))
    cx1, cy1 = max(0, x1 - pad_x), max(0, y1 - pad_y)
    cx2, cy2 = min(width, x2 + pad_x), min(height, y2 + pad_y)
    crop_h, crop_w = cy2 - cy1, cx2 - cx1
    if (crop_h, crop_w) == (height, width):
        return None

    long_edge = max(crop_h, crop_w)
    if long_edge < MIN_CROP_LONG_EDGE:
        scale = MIN_CROP_LONG_EDGE / long_edge
    elif long_edge > MAX_CROP_LONG_EDGE:
        scale = MAX_CROP_LONG_EDGE / long_edge
    else:
        scale = 1.0
    target_h = snap_multiple(crop_h * scale)
    target_w = snap_multiple(crop_w * scale)
    return (cx1, cy1, cx2, cy2), (target_h, target_w)


def crop_donor_image(donor, plan):
    if not plan:
        return donor[:1]
    (x1, y1, x2, y2), (target_h, target_w) = plan
    crop = donor[:1, y1:y2, x1:x2, :]
    crop_h, crop_w = crop.shape[1:3]
    if (target_h, target_w) != (crop_h, crop_w):
        chw = crop.movedim(-1, 1)
        if target_h >= crop_h and target_w >= crop_w:
            chw = F.interpolate(chw, size=(target_h, target_w), mode="bicubic", align_corners=False)
        else:
            chw = F.interpolate(chw, size=(target_h, target_w), mode="area")
        crop = chw.movedim(1, -1).clamp(0.0, 1.0)
    return crop


def remap_box_to_crop(box, crop_norm):
    c_left, c_top, c_right, c_bottom = crop_norm
    cw = max(1e-6, c_right - c_left)
    ch = max(1e-6, c_bottom - c_top)
    return (
        max(0.0, min(1.0, (box[0] - c_left) / cw)),
        max(0.0, min(1.0, (box[1] - c_top) / ch)),
        max(0.0, min(1.0, (box[2] - c_left) / cw)),
        max(0.0, min(1.0, (box[3] - c_top) / ch)),
    )


def edit_source_slot(edit):
    slot = edit.get("source_image", 2)
    try:
        slot = int(slot)
    except (TypeError, ValueError, OverflowError):
        return 2
    return slot if slot in DONOR_SLOTS else 2


def plan_references(edits, dimensions, crop_source, state):
    groups = {}
    for edit in edits:
        if completed_transfer(edit):
            groups.setdefault(edit_source_slot(edit), []).append(edit)
    free = [slot for slot in DONOR_SLOTS if slot not in groups]
    if crop_source and state.get("individual_crops"):
        for group in list(groups.values()):
            while len(group) > 1 and free:
                groups[free.pop(0)] = [group.pop(1)]
    meta = {}
    for output in sorted(groups):
        group = groups[output]
        slot = edit_source_slot(group[0])
        for edit in group:
            edit["_output"] = output
        width, height = dimensions.get(slot, (0, 0))
        padding = bounded(state.get("crop_padding"), 12, 100)
        boxes = [read_box(edit["source"]) for edit in group]
        plan = crop_plan(width, height, boxes, padding) if crop_source and width and height else None
        crop_norm = FULL_FRAME_BOX
        if plan:
            (x1, y1, x2, y2), (height_out, width_out) = plan
            crop_norm = (x1 / width, y1 / height, x2 / width, y2 / height)
        else:
            width_out, height_out = width, height
        meta[output] = dict(slot=slot, prompt_image=2 + len(meta), cropped=bool(plan), plan=plan,
                            crop_norm=crop_norm, count=len(group), size=(width_out, height_out))
    return meta


def transfer_references(edits, donors, crop_source=True, state=None):
    dimensions = {slot: (image.shape[2], image.shape[1]) for slot, image in donors.items() if image is not None}
    meta = plan_references(edits, dimensions, crop_source, state or {})
    outputs = dict.fromkeys(DONOR_SLOTS)
    for output, info in meta.items():
        slot = info["slot"]
        if donors.get(slot) is None:
            raise ValueError(f"Connect image_{slot} to use a Transfer edit from Image {slot}.")
        outputs[output] = crop_donor_image(donors[slot], info["plan"])
    return outputs, meta



def style_instruction(edit, source, target, meta):
    reference = f"image {meta['prompt_image']}"
    relative = remap_box_to_crop(source, meta["crop_norm"])
    if source != FULL_FRAME_BOX and (not meta["cropped"] or meta["count"] > 1):
        reference = f"the {box_location(relative)} of {reference}"
    destination = "all of image 1" if target == FULL_FRAME_BOX else f"the {box_location(target)} region of image 1"
    choice = text_field(edit.get("style_focus"))
    focus = STYLE_FOCUS.get(choice, STYLE_FOCUS["overall"])
    subject = text_field(edit.get("subject"))
    if subject:
        reference += f" ({subject})"
    feature = {"palette": "color palette", "lighting": "lighting", "texture": "brushwork and texture"}.get(choice, "visual style")
    clause = f"apply the {feature} of {reference} to {destination}"
    parts = [
        f"Restyle {destination} using the {focus} from {reference}.",
        "Keep the composition, perspective, subject identities and shapes of image 1 except for separately requested edits.",
        "Do not import objects, people, text or layout from the style reference.",
    ]
    if target != FULL_FRAME_BOX:
        parts.append("Limit this style change to the specified region and blend its edges naturally.")
    details = ensure_sentence(text_field(edit.get("description")))
    if details:
        parts.append(details)
    return clause, " ".join(parts)


def transfer_instruction(
    subject,
    source,
    target,
    description="",
    cropped=False,
    single_transfer=True,
    crop_norm=(0.0, 0.0, 1.0, 1.0),
    prompt_image=2,
    kind="object",
):
    item = with_article(subject)
    if cropped and single_transfer:
        source_phrase = f"{item} shown in image {prompt_image}"
    else:
        rel_box = remap_box_to_crop(source, crop_norm) if cropped else source
        source_phrase = f"{item} from the {box_location(rel_box)} of image {prompt_image}"

    if kind == "background":
        parts = [
            f"Replace the background of image 1 with {source_phrase}.",
            "Place the new background behind the foreground, respecting any other requested edits. Match perspective, lighting and depth of field.",
            f"Exclude any people or foreground subjects from image {prompt_image}.",
        ]
    elif kind == "hair":
        parts = [
            f"Change the hair framing the face in the {hair_location(target)} of image 1. Match {source_phrase} from roots to ends, including color, texture, volume, length and styling.",
            "Keep the original face, expression, identity and headwear unless separately edited.",
            f"Exclude the face, body, clothing, and background of image {prompt_image}.",
        ]
    elif kind in {"face", "clothing", "texture"}:
        rules = {
            "face": "Match the facial features while keeping the original pose, hair and surrounding details.",
            "clothing": "Replace only the specified garment. Match its cut, fabric, color and pattern. Keep the original pose and body shape.",
            "texture": "Transfer only the surface texture and material. Retain the original shape, silhouette and lighting.",
        }
        parts = [f"Use {source_phrase} as the {kind} reference for this region of image 1.", rules[kind]]
    else:
        parts = [
            f"Replace what is currently in this region of image 1 with {source_phrase}.",
            f"Preserve the exact design, colors, materials, and details of {item} from image {prompt_image} while adapting its fit, perspective, lighting, and shadows naturally to image 1.",
            f"Exclude the background of image {prompt_image}.",
        ]
    if description:
        parts.append(ensure_sentence(description))
    return " ".join(parts)


def mask_region(edit, box, width, height):
    x1, y1, x2, y2 = pixel_bounds(box, width, height)
    default = max(2, round(min(x2 - x1, y2 - y1) * 0.12)) if edit["action"] == "transfer" else 0
    grow = bounded(edit.get("expand"), 0, 2048)
    feather = bounded(edit.get("feather"), default, 2048)
    return (max(0, x1 - grow), max(0, y1 - grow), min(width, x2 + grow), min(height, y2 + grow), feather)


def paint_region(mask, region):
    x1, y1, x2, y2, margin = region
    if not margin or (x1 == y1 == 0 and (y2, x2) == mask.shape[-2:]):
        mask[:, y1:y2, x1:x2] = 1
        return
    _, height, width = mask.shape
    left, right = max(0, x1 - margin), min(width, x2 + margin)
    top, bottom = max(0, y1 - margin), min(height, y2 + margin)
    x = torch.arange(left, right, dtype=mask.dtype)
    y = torch.arange(top, bottom, dtype=mask.dtype)
    wx = 1 - torch.maximum(x1 - x, x - (x2 - 1)).clamp(0, margin) / margin
    wy = 1 - torch.maximum(y1 - y, y - (y2 - 1)).clamp(0, margin) / margin
    pixels = mask[:, top:bottom, left:right]
    torch.maximum(pixels, wy[:, None] * wx, out=pixels)



def resize_instruction(subject, source, target, description=""):
    left, top, right, bottom = source
    width = round(100 * (target[2] - target[0]) / (right - left))
    height = round(100 * (target[3] - target[1]) / (bottom - top))
    if min(width, height) >= 100 and max(width, height) > 100:
        verb = "Enlarge"
    elif max(width, height) <= 100 and min(width, height) < 100:
        verb = "Shrink"
    else:
        verb = "Resize"
    item = with_article(subject)
    parts = [
        f"{verb} {item} from the {box_location(source)} of image 1 to {width}% of its original width "
        f"and {height}% of its original height, fitting it to this region.",
        "Keep it recognizable and blend any exposed area naturally into the surrounding scene.",
    ]
    if description:
        parts.append(ensure_sentence(description))
    return " ".join(parts), verb.lower()


def join_clauses(clauses):
    if not clauses:
        return ""
    if len(clauses) == 1:
        return clauses[0]
    if len(clauses) == 2:
        return f"{clauses[0]} and {clauses[1]}"
    return ", ".join(clauses[:-1]) + f", and {clauses[-1]}"


def build_caption(
    edits,
    instructions,
    width,
    height,
    caption_format="instruction_caption",
    transfer_meta=None,
):
    elements = []
    summary_clauses = []
    magic_lines = []
    has_background_change = False
    regions = []
    protected = []
    transfer_meta = transfer_meta or {}
    styles = []
    global_style = False
    face_change = False

    for edit in edits:
        action = edit.get("action")
        source = read_box(edit.get("source"))
        if action not in ACTIONS or source is None:
            continue
        name = text_field(edit.get("subject"))
        subject = name or "the subject"
        item = with_article(subject)
        description = text_field(edit.get("description"))
        target = (read_box(edit.get("target")) or source) if action in {"move", "resize"} else source

        if action == "protect":
            protected.append(mask_region(edit, source, width, height))
            continue
        if action == "transfer":
            target = transfer_target_box(edit)
            slot = edit.get("_output", edit_source_slot(edit))
            meta = transfer_meta.get(slot)
            if target is None or meta is None:
                continue
            prompt_image = meta["prompt_image"]
            kind = transfer_type(edit)
            bg_edit = kind == "background"
            if kind == "style":
                clause, desc = style_instruction(edit, source, target, meta)
                style = {"type": "style", "desc": desc}
                if target == FULL_FRAME_BOX:
                    global_style = True
                else:
                    style["bbox"] = norm_bbox(target)
                styles.append(style)
                if caption_format == "compositional_deconstruction":
                    elements.append(layout_element(target, desc))
                summary_clauses.append(clause)
                magic_lines.append(desc)
                if edit.get("include_mask", True):
                    regions.append(mask_region(edit, target, width, height))
                continue
            face_change |= kind == "face"
            if bg_edit:
                has_background_change = True
            desc = transfer_instruction(
                subject,
                source,
                target,
                description=description,
                cropped=meta["cropped"],
                single_transfer=meta["count"] == 1,
                crop_norm=meta["crop_norm"],
                prompt_image=prompt_image,
                kind=kind,
            )
            full_frame = (target[2] - target[0]) * (target[3] - target[1]) >= 0.85
            if bg_edit and full_frame and caption_format == "instruction_caption":
                elements.append({"type": "obj", "desc": desc})
            else:
                elements.append(layout_element(target, desc))
            if bg_edit:
                clause = f"replace the background of image 1 with {item} from image {prompt_image}"
            elif kind == "hair":
                clause = f"change the hair framing the face in the {hair_location(target)} of image 1 to match the hairstyle and color in image {prompt_image}"
            elif kind in {"object", "clothing"}:
                clause = f"replace the {box_location(target)} region of image 1 with {item} from image {prompt_image}"
            else:
                clause = f"transfer the {kind} of {item} from image {prompt_image} to the {box_location(target)} of image 1"
            summary_clauses.append(clause)
            magic_lines.append(desc if kind == "hair" or (bg_edit and full_frame) else f"In the {box_location(target)} of image 1, {desc[0].lower()}{desc[1:]}")
        elif action in {"replace", "recolor", "text"}:
            if not description:
                continue
            if action == "replace":
                instruction = f"replace {item} with {description}"
                details = "Match the scene's perspective, lighting and shadows."
            elif action == "recolor":
                instruction = f"recolor {item} to {description}"
                details = "Preserve its texture, shading, shape and material."
            else:
                original = json.dumps(name, ensure_ascii=False) if name else "the existing text"
                new_text = json.dumps(description, ensure_ascii=False)
                instruction = f"replace {original} with exactly {new_text}"
                details = "Match the original typography, alignment and perspective."
            desc = f"{ensure_sentence(instruction[0].upper() + instruction[1:])} {details}"
            elements.append(layout_element(target, desc))
            summary_clauses.append(f"{instruction.rstrip('.')} in the {box_location(target)} of image 1")
            magic_lines.append(f"In the {box_location(target)} of image 1, {desc[0].lower()}{desc[1:]}")
        elif action == "remove":
            parts = [f"Remove {item} and its shadow from this region of image 1, filling the space naturally with the surrounding scene."]
            if description:
                parts.append(ensure_sentence(description))
            elements.append(layout_element(target, " ".join(parts)))
            summary_clauses.append(f"remove {item} from the {box_location(target)} of image 1")
            magic_lines.append(ensure_sentence(f"Remove {item} from the {box_location(target)} of image 1" + (f" ({description})" if description else "")))
        elif action == "add":
            if not name and not description:
                continue
            added = name or "the described object"
            parts = [f"Add {added} inside this region of image 1, matching the scene's perspective, lighting, and shadows."]
            if description:
                parts.append(ensure_sentence(description))
            elements.append(layout_element(target, " ".join(parts)))
            summary_clauses.append(f"add {added} in the {box_location(target)} of image 1")
            magic_lines.append(ensure_sentence(f"Add {added} in the {box_location(target)} of image 1" + (f": {description}" if description else "")))
        elif action == "change":
            if not description and not name:
                continue
            bg_edit = transfer_type(edit) == "background"
            if bg_edit:
                has_background_change = True
            if name and description:
                desc = f"Change {with_article(name)} in this region of image 1: {ensure_sentence(description)}"
                clause = description.rstrip(".!?") if name.lower() in description.lower() else f"change {with_article(name)} ({description.rstrip('.!?')})"
                magic_line = f"In the {box_location(target)} of image 1, change {with_article(name)}: {description}"
            else:
                text = description or name
                desc = f"Edit this region of image 1: {ensure_sentence(text)}"
                clause = text.rstrip(".!?")
                magic_line = f"In the {box_location(target)} of image 1: {text}"
            full_frame = (target[2] - target[0]) * (target[3] - target[1]) >= 0.85
            if bg_edit and full_frame and caption_format == "instruction_caption":
                elements.append({"type": "obj", "desc": desc})
            else:
                elements.append(layout_element(target, desc))
            summary_clauses.append(clause)
            magic_lines.append(ensure_sentence(magic_line))
        else:
            left = max(source[0], target[0])
            top = max(source[1], target[1])
            right = min(source[2], target[2])
            bottom = min(source[3], target[3])
            if left >= right or top >= bottom:
                elements.append(layout_element(source, f"Clear the original location of {item} in image 1 and fill the space to match the surrounding scene."))
            elif action == "move" and source != target:
                elements.append(layout_element(source, f"Restore the surrounding scene in image 1 wherever {item} vacates its original location."))
            if action == "move":
                parts = [f"Move {item} from the {box_location(source)} of image 1 to this region, preserving its appearance, orientation, and size. Leave only one instance."]
                if description:
                    parts.append(ensure_sentence(description))
                elements.append(layout_element(target, " ".join(parts)))
                summary_clauses.append(f"move {item} to the {box_location(target)} of image 1")
                magic_lines.append(ensure_sentence(f"Move {item} from the {box_location(source)} to the {box_location(target)} of image 1" + (f" ({description})" if description else "")))
            else:
                desc, verb = resize_instruction(subject, source, target, description=description)
                elements.append(layout_element(target, desc))
                summary_clauses.append(f"{verb} {item} in image 1")
                magic_lines.append(desc.replace("this region", f"the {box_location(target)} region of image 1"))

        if edit.get("include_mask", True):
            boxes = (target,) if action == "transfer" or target == source else (source, target)
            regions.extend(mask_region(edit, box, width, height) for box in boxes)

    if summary_clauses:
        ending = "." if global_style else ", keeping the rest of image 1 unchanged."
        high_level_core = f"Edit image 1 to {join_clauses(summary_clauses)}{ending}"
    else:
        high_level_core = f"Apply the specified edits to image 1. {PRESERVE_SCENE}"
    high_level = " ".join(filter(None, [ensure_sentence(instructions), high_level_core]))

    preserve_content = PRESERVE_FOREGROUND if has_background_change else PRESERVE_CONTENT
    if face_change:
        preserve_content = "Keep all unedited details and the pose of image 1 unchanged."
    if styles:
        preserve_content = "Preserve the composition and all subjects and objects of image 1 except for explicitly requested content edits."
    keep_style = "Keep the original style outside the specified regions." if styles else PRESERVE_STYLE
    if caption_format == "compositional_deconstruction":
        caption = {
            "high_level_description": high_level,
            "compositional_deconstruction": {"background": "", "elements": elements},
        }
    else:
        caption = {
            "instruction_caption": {
                "high_level_instruction": high_level,
                "content_change_instructions": elements,
                "content_that_stay_the_same": [{"type": "obj", "desc": preserve_content}],
                "style_change_instructions": styles,
                "style_that_stay_the_same": [] if global_style else [{"type": "style", "desc": keep_style}],
            }
        }

    magic_parts = [ensure_sentence(instructions), *magic_lines]
    if not global_style:
        magic_parts.append("Keep all unedited regions unchanged." if styles else PRESERVE_SCENE)
    magic_prompt = " ".join(filter(None, magic_parts))
    return json.dumps(caption, ensure_ascii=False, separators=(",", ":")), regions, protected, magic_prompt


async def inspect_edits(request):
    from aiohttp import web

    try:
        data = await request.json()
        state = read_state(data["state"])
        edits = base_edits(state)
        dimensions = {int(slot): (int(w), int(h)) for slot, (w, h) in data["dimensions"].items()}
        if any(not (0 < d <= 131072) for pair in dimensions.values() for d in pair):
            raise ValueError
        meta = plan_references(edits, dimensions, data.get("crop", True), state)
        width, height = dimensions.get(1, (1000, 1000))
        caption, regions, protected, magic = build_caption(
            edits, text_field(state.get("instructions")), width, height, data.get("format"), meta)
        return web.json_response(dict(caption=caption, magic=magic, references=meta, regions=regions,
                                      protected=protected, size=(width, height)))
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError):
        raise web.HTTPBadRequest(text="Invalid box editor preview.")



class Ideogram46BoxEditor(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Ideogram46BoxEditor",
            display_name="Ideogram 4.6 Box Editor",
            category="image/editing",
            search_aliases=["bbox", "ideogram", "move object", "resize object", "remove object", "multi image", "style transfer"],
            description="Draw edits over Image 1 and optionally transfer objects from up to 4 reference images (Images 2–5). Outputs Ideogram 4.6 instruction_caption JSON with bboxes for CLIP Text Encode, cropped transfer references for Set Reference Multi Latent, and a plain-text magic_prompt for Ideogram 4.6 Magic Prompt.",
            inputs=[
                io.Image.Input("image", tooltip="Image 1 is always the base. Draw destination and single-image edit boxes here."),
                io.Image.Input("image_2", optional=True, tooltip="Image 2 object reference. Draw transfer source boxes here."),
                io.Image.Input("image_3", optional=True, tooltip="Image 3 object reference. Draw transfer source boxes here."),
                io.Image.Input("image_4", optional=True, tooltip="Image 4 object reference. Draw transfer source boxes here."),
                io.Image.Input("image_5", optional=True, tooltip="Image 5 object reference. Draw transfer source boxes here."),
                io.String.Input("editor_state", default="{}", socketless=True, advanced=True),
                io.Boolean.Input(
                    "crop_transfer_reference",
                    default=True,
                    advanced=True,
                    tooltip="Crop each transfer reference to its drawn source box(es) with margin, snapped to 32 px multiples so Ideogram 4.6 focuses cleanly on the transferred object.",
                ),
                io.Combo.Input(
                    "caption_format",
                    options=["instruction_caption", "compositional_deconstruction"],
                    default="instruction_caption",
                    advanced=True,
                    tooltip="Ideogram 4.6 edit JSON schema. 'instruction_caption' (default) is Ideogram 4.6's native edit format with bboxes; 'compositional_deconstruction' is the legacy Ideogram 4 T2I layout format.",
                ),
            ],
            outputs=[
                io.String.Output("prompt", tooltip="Ideogram 4.6 instruction_caption JSON (with bboxes) for CLIP Text Encode."),
                io.Mask.Output("edit_mask", tooltip="Covers the marked edit regions. Connect to Ideogram 4.6 Snapback's mask input (or Image Composite Masked)."),
                io.Image.Output("reference_image", tooltip="Image 1, the base. Connect as the first image in Set Reference Multi Latent (and Magic Prompt / Snapback)."),
                io.Image.Output("transfer_reference", tooltip="Image 2 transfer reference (cropped by default). Connect to Set Reference Multi Latent / Magic Prompt."),
                io.String.Output("magic_prompt", tooltip="Optional plain-language edit request to feed into Ideogram 4.6 Magic Prompt instead of encoding prompt directly."),
                io.Image.Output("transfer_reference_3", tooltip="Image 3 transfer reference (cropped by default). Connect to Set Reference Multi Latent / Magic Prompt."),
                io.Image.Output("transfer_reference_4", tooltip="Image 4 transfer reference (cropped by default). Connect to Set Reference Multi Latent / Magic Prompt."),
                io.Image.Output("transfer_reference_5", tooltip="Image 5 transfer reference (cropped by default). Connect to Set Reference Multi Latent / Magic Prompt."),
                io.Mask.Output("protect_mask", tooltip="Restore original pixels with Image Composite Masked after Snapback. Source = reference_image, destination = edited image."),
            ],
            is_output_node=True,
        )

    @classmethod
    def execute(
        cls,
        image,
        editor_state,
        image_2=None,
        image_3=None,
        image_4=None,
        image_5=None,
        crop_transfer_reference=True,
        caption_format="instruction_caption",
    ):
        state = read_state(editor_state)
        edits = base_edits(state)
        donors = {2: image_2, 3: image_3, 4: image_4, 5: image_5}
        refs, meta = transfer_references(edits, donors, crop_source=crop_transfer_reference, state=state)
        _, height, width, _ = image.shape
        prompt, regions, protected, magic_prompt = build_caption(
            edits,
            text_field(state.get("instructions")),
            width,
            height,
            caption_format=caption_format,
            transfer_meta=meta,
        )
        mask = torch.zeros((1, height, width), dtype=torch.float32)
        protect_mask = torch.zeros_like(mask)
        for region in regions:
            paint_region(mask, region)
        for region in protected:
            paint_region(protect_mask, region)
        if protected:
            mask.masked_fill_(protect_mask >= 1, 0)
        previews = {"reference_preview": ui.PreviewImage(image[:1], cls=cls).values}
        for slot, donor in donors.items():
            if donor is not None:
                previews[f"reference_preview_{slot}"] = ui.PreviewImage(donor[:1], cls=cls).values
        return io.NodeOutput(
            prompt,
            mask,
            image,
            refs[2],
            magic_prompt,
            refs[3],
            refs[4],
            refs[5],
            protect_mask,
            ui=previews,
        )


class Ideogram46BoxEditorExtension(ComfyExtension):
    async def get_node_list(self):
        return [Ideogram46BoxEditor, BoxEditorCrop, LocalStitch, LocalCrop]


async def comfy_entrypoint():
    from server import PromptServer

    PromptServer.instance.routes.post("/ideogram46/inspect")(inspect_edits)
    return Ideogram46BoxEditorExtension()


WEB_DIRECTORY = "./web"
