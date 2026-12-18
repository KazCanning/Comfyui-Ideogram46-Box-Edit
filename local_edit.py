"""Single-image crop and stitch for Ideogram 4.6."""
import json
import re

import torch
import torch.nn.functional as F

from comfy_api.latest import io
from comfy_execution.graph_utils import ExecutionBlocker


LocalPatch = io.Custom("LOCAL_PATCH_46")
CATEGORY = "image/editing"


def axis(start, end, limit, pad, minimum):
    requested = max(minimum, end - start + 2 * pad)
    size = ((min(requested, limit) + 31) // 32) * 32
    origin = max(0, min((start + end - size) // 2, limit - size))
    return origin, size, min(size, limit - origin)


class LocalCrop(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="IdeogramLocalCrop46",
            display_name="Local Edit • Instruction and Crop",
            search_aliases=["Ideogram 4.6 local crop"],
            category=CATEGORY,
            inputs=[
                io.Image.Input("image"),
                io.BoundingBox.Input("boxes"),
                io.String.Input("instruction", multiline=True, default="Remove the woman and reconstruct the background."),
                io.Int.Input("padding", default=192, min=32, max=2048),
                io.Int.Input("feather", default=32, min=0, max=512),
                io.Int.Input("minimum_side", default=768, min=256, max=2048, step=32),
            ],
            outputs=[
                io.Image.Output(display_name="crop"),
                io.Mask.Output(display_name="edit_mask"),
                LocalPatch.Output(display_name="placement"),
                io.String.Output(display_name="prompt"),
            ],
        )

    @classmethod
    def execute(cls, image, boxes, instruction, padding, feather, minimum_side):
        if isinstance(boxes, dict):
            boxes = [boxes]
        if boxes and len(boxes) == 1 and isinstance(boxes[0], list):
            boxes = boxes[0]
        if not boxes:
            return io.NodeOutput(*((ExecutionBlocker(None),) * 4))
        if len(boxes) != 1 or len(image) != 1:
            raise ValueError("Use one image and draw one box per edit.")
        if not instruction.strip():
            raise ValueError("Enter an edit instruction.")

        _, height, width, _ = image.shape
        box = boxes[0]
        left, top = round(box["x"]), round(box["y"])
        right, bottom = left + round(box["width"]), top + round(box["height"])
        if not (0 <= left < right <= width and 0 <= top < bottom <= height):
            raise ValueError("Redraw the box inside the current image.")

        pad = max(padding, feather + 16)
        x, w, cw = axis(left, right, width, pad, minimum_side)
        y, h, ch = axis(top, bottom, height, pad, minimum_side)
        tile = image[:, y:y+ch, x:x+cw, :]
        if cw < w or ch < h:
            tile = F.pad(tile.movedim(-1, 1), (0, w-cw, 0, h-ch), mode="replicate").movedim(1, -1)

        left, right = left - x, right - x
        top, bottom = top - y, bottom - y

        def distance(n, start, end):
            z = torch.arange(n, device=image.device, dtype=torch.float32)
            return torch.maximum(start - z, z - end + 1).clamp_min(0)

        dist = torch.hypot(distance(h, top, bottom)[:, None], distance(w, left, right)[None, :])
        mask = (dist == 0).float()[None]
        f = (1 - dist / max(1, feather)).clamp(0, 1)
        alpha = (f * f * (3 - 2 * f))[None, :ch, :cw, None]
        prompt = (
            f"{instruction.strip()} The target is inside the rectangle from "
            f"({left/w:.1%}, {top/h:.1%}) to ({right/w:.1%}, {bottom/h:.1%}), "
            "measured from the top left of this image. Keep the camera, lighting, "
            "scale and surroundings unchanged. Do not draw the rectangle."
        )
        return io.NodeOutput(tile.contiguous(), mask, (x, y, cw, ch, w, h, alpha), prompt)


def box_location(box):
    top, left, bottom, right = box
    horizontal = ("left", "center", "right")[min(2, (left + right) * 3 // 2000)]
    vertical = ("upper", "middle", "lower")[min(2, (top + bottom) * 3 // 2000)]
    return "center" if (vertical, horizontal) == ("middle", "center") else f"{vertical} {horizontal}"


def crop_caption(prompt, magic_prompt, width, height, x, y, w, h):
    data = json.loads(prompt)
    caption = data.get("instruction_caption", data)
    elements = caption.get("content_change_instructions", []) + caption.get("style_change_instructions", [])
    elements += caption.get("compositional_deconstruction", {}).get("elements", [])
    locations = {}
    for item in elements:
        if "bbox" not in item:
            continue
        # Ideogram encodes [top, left, bottom, right] in thousandths of the image.
        box = item["bbox"]
        coords = [round((value * size - offset * 1000) / extent)
                  for value, size, offset, extent in zip(box, (height, width) * 2, (y, x) * 2, (h, w) * 2)]
        top, left, bottom, right = [max(0, min(1000, v)) for v in coords]
        top, left = min(999, top), min(999, left)
        item["bbox"] = [top, left, max(top + 1, bottom), max(left + 1, right)]
        locations.setdefault(box_location(box), set()).add(box_location(item["bbox"]))

    def relocate(text):
        def replace(match):
            choices = locations.get(match[1])
            if not choices:
                return match[0]
            return "the " + (next(iter(choices)) if len(choices) == 1 else "marked region")

        return re.sub(r"\bthe ((?:upper|middle|lower) (?:left|center|right)|center)(?= of image 1\b| to the )", replace, text)

    for key in ("high_level_instruction", "high_level_description"):
        if key in caption:
            caption[key] = relocate(caption[key])
    for item in elements:
        if "desc" in item:
            item["desc"] = relocate(item["desc"])
    return json.dumps(data, ensure_ascii=False, separators=(",", ":")), relocate(magic_prompt)


class BoxEditorCrop(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Ideogram46BoxMaskCrop",
            display_name="Ideogram 4.6 • Crop from Edit Mask",
            category=CATEGORY,
            description="Crop around all active edits. Use the Box Editor's expand and feather settings for blending.",
            inputs=[
                io.Image.Input("image"),
                io.Mask.Input("edit_mask"),
                io.String.Input("prompt", force_input=True),
                io.String.Input("magic_prompt", force_input=True),
                io.Int.Input("padding", default=192, min=32, max=2048),
                io.Int.Input("minimum_side", default=768, min=256, max=2048, step=32),
                io.Mask.Input("protect_mask", optional=True),
            ],
            outputs=[
                io.Image.Output(display_name="crop"),
                io.Mask.Output(display_name="edit_mask"),
                LocalPatch.Output(display_name="placement"),
                io.String.Output(display_name="prompt"),
                io.String.Output(display_name="magic_prompt"),
            ],
        )

    @classmethod
    def execute(cls, image, edit_mask, prompt, magic_prompt, padding, minimum_side, protect_mask=None):
        batch, height, width, _ = image.shape
        if batch != 1 or edit_mask.shape != (1, height, width):
            raise ValueError("Connect one image and its matching Box Editor mask.")
        if protect_mask is not None and protect_mask.shape != edit_mask.shape:
            raise ValueError("Use the protect mask from the same Box Editor.")
        active = edit_mask[0] > 0
        rows = active.any(dim=1).nonzero().flatten()
        if not rows.numel():
            return io.NodeOutput(*((ExecutionBlocker(None),) * 5))
        cols = active.any(dim=0).nonzero().flatten()
        x, w, cw = axis(int(cols[0]), int(cols[-1]) + 1, width, padding, minimum_side)
        y, h, ch = axis(int(rows[0]), int(rows[-1]) + 1, height, padding, minimum_side)
        tile = image[:, y:y+ch, x:x+cw, :]
        mask = edit_mask[:, y:y+ch, x:x+cw].clamp(0, 1)
        alpha = mask
        if protect_mask is not None:
            alpha = mask * (1 - protect_mask[:, y:y+ch, x:x+cw].to(mask).clamp(0, 1))
        if cw < w or ch < h:
            pad = (0, w-cw, 0, h-ch)
            tile = F.pad(tile.movedim(-1, 1), pad, mode="replicate").movedim(1, -1)
            mask = F.pad(mask, pad)
        placement = (x, y, cw, ch, w, h, alpha.unsqueeze(-1))
        prompt, magic_prompt = crop_caption(prompt, magic_prompt, width, height, x, y, w, h)
        return io.NodeOutput(tile.contiguous(), mask, placement, prompt, magic_prompt)


class LocalStitch(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="IdeogramLocalStitch46",
            display_name="Local Edit • Stitch to Original",
            search_aliases=["Ideogram 4.6 stitch"],
            category=CATEGORY,
            inputs=[io.Image.Input("original"), io.Image.Input("edited"), LocalPatch.Input("placement")],
            outputs=[io.Image.Output()],
        )

    @classmethod
    def execute(cls, original, edited, placement):
        x, y, cw, ch, w, h, alpha = placement
        if edited.shape != (1, h, w, original.shape[-1]):
            raise ValueError("Edited crop size changed. Keep reference resolution and batch size 1.")
        if len(original) != 1 or y + ch > original.shape[1] or x + cw > original.shape[2]:
            raise ValueError("Connect the same original image to both local edit nodes.")
        out = original.clone()
        region = out[:, y:y+ch, x:x+cw, :]
        patch = edited[:, :ch, :cw, :].to(region)
        weight = alpha.to(region)
        region.copy_(torch.where(weight == 0, region, torch.lerp(region, patch, weight)))
        return io.NodeOutput(out)
