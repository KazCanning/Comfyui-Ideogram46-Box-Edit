# Ideogram 4.6 Box Editor for ComfyUI

Draw boxes on a base image to move, resize, remove, change, add, replace, or recolor objects and edit text. Transfer objects, clothing, hair, faces, backgrounds, textures, or styles from up to four reference images.

## Installation

From your ComfyUI `custom_nodes` directory, run

```sh
git clone https://github.com/KazCanning/Comfyui-Ideogram46-Box-Edit.git
```

Restart ComfyUI, refresh the browser, and search for **Ideogram 4.6 Box Editor** under **image/editing**. Use a ComfyUI build that includes Ideogram 4.6 Snapback, Magic Prompt, and Set Reference Multi Latent. Keep only one copy of the node installed.

The package also includes **Ideogram 4.6 • Crop from Edit Mask**, **Local Edit • Stitch to Original**, and **Local Edit • Instruction and Crop** under **image/editing**. If you installed the earlier standalone `custom_nodes/ideogram_local_edit.py`, move that file out of `custom_nodes` to avoid duplicate registrations.

## Example workflows

Drag a JSON file into ComfyUI. Choose your own pictures in the **Load Image** nodes and adjust the example boxes to fit. The filenames are placeholders. No photos or model weights are bundled.

| Workflow | Images to load | Try it |
| --- | --- | --- |
| [1 image](ExampleWorkflows/Ideogram-4.6-1-Image.json) | A desk with a lamp | Recolor the lamp matte teal. |
| [Soft-edge local edit](ExampleWorkflows/Ideogram-4.6-Box-Editor-Local.json) | A desk with a lamp | Adjust the sample box around the lamp. It uses **Grow px 32** and **Fade px 40** to blend the edited crop into the original. Set these per box for new edits. |
| [2 images](ExampleWorkflows/Ideogram-4.6-2-Images.json) | A desk and a mug | Transfer the mug onto the desk. |
| [3 images](ExampleWorkflows/Ideogram-4.6-3-Images.json) | A desk, a mug, and a plant | Position each object separately on the desk. |

### Models used in the examples

Choose matching files in the loaders if your filenames differ. The examples use the direct caption by default. The Magic Prompt branch is wired in, so select a valid LoRA in its loader even if the switch is off.

| Folder under `ComfyUI/models` | Filename |
| --- | --- |
| `diffusion_models` | `ideogram_4.6_int8_convrot.safetensors` |
| `text_encoders` | `qwen3vl_8b_int8_convrot.safetensors` |
| `vae` | `flux2-vae.safetensors` |
| `loras` | `qwen3vl_8b_ideogram_4.6_magic_prompt_lora_bf16.safetensors` |

## Making an edit

1. Choose an action and draw a box. For **Transfer**, draw the source on a reference image first, then draw its destination on Image 1. Choose a transfer type to override automatic detection.
2. Select an edit in the list to adjust either box, enter details, or duplicate it. Use **Expand** and **Side by side** to compare the source and destination.
3. Open **Prompt & reference crops** to inspect the caption and check how active references are numbered. The prompt counts only active donors, in connected output order. If you enable separate crops, wire all four transfer outputs in order to both reference consumers.
4. Use **Mask** to check coverage and run the workflow.

### Style transfer

Open the two-image example and disable its mug edit. Load the picture to restyle as **Image 1** and a style reference as **Image 2**. Click **Style Transfer** to use the full reference on the whole base image. With multiple references, select the desired image tab first or change **Source image** in the edit.

- Choose **Overall style**, **Palette**, **Lighting**, or **Brushwork & texture**. Add optional style notes for a more specific look.
- To restyle one region, drag a box on Image 1. **Apply to whole image** resets that selection.
- To sample just part of the reference, switch to its tab and draw a box. **Use full reference** resets the sample.

The node sends the reference and style instructions to Ideogram. The model determines how closely it follows them. A regional box guides the model, and Snapback can keep changes outside the box. Use **Protect** for areas that must stay unchanged.

### Masks and protection

- **Enabled** includes the edit in the workflow. Turn it off to skip the edit without deleting it.
- **In mask** includes the region in `edit_mask`. Turn it off to keep the instruction while letting Snapback detect changes. Snapback keeps edited pixels where the mask exceeds 0.5 and can also keep detected changes outside the boxes.
- **Protect** marks pixels to restore from Image 1. Each example connects `protect_mask` to **Image Composite Masked** after Snapback, with the edited result as destination and the base as source.
- **Grow px** expands the mask. **Fade px** softens its edge. A mask is rectangular and does not trace an object's outline.

### Canvas controls

| Control | Action |
| --- | --- |
| Mouse wheel, Alt + drag, Fit | Zoom, pan, reset view |
| Arrow keys, Shift + arrows | Nudge by 1 or 10 pixels |
| Ctrl/Cmd + Z, Ctrl/Cmd + Shift + Z | Undo, redo |
| Delete or Backspace | Delete the selected edit |
