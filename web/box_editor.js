import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const DONOR_SLOTS = [2, 3, 4, 5];
const ALL_SLOTS = [1, ...DONOR_SLOTS];
const actions = {
  move: { label: "Move", hint: "Draw around the object, then drag its destination box." },
  resize: { label: "Resize", hint: "Draw around the object, then pull a corner of its destination box." },
  remove: { label: "Remove", hint: "Draw around the object and any shadow you want removed." },
  change: { label: "Change", hint: "Draw around the object, then describe the change." },
  add: { label: "Add", hint: "Draw where the new object should appear." },
  replace: { label: "Replace", hint: "Draw around the object, then name its replacement." },
  recolor: { label: "Recolor", hint: "Draw around the object, then enter the new color." },
  text: { label: "Text", hint: "Draw around the lettering, then enter the replacement text." },
  protect: { label: "Protect", hint: "Draw pixels to restore with protect_mask after Snapback." },
  transfer: { label: "Transfer", hint: "Draw around the object on a reference image (Image 2–5)." },
};
const hasDestination = (action) => action === "move" || action === "resize" || action === "transfer";
const clamp = (value, max = 1) => Math.min(Math.max(0, value), Math.max(0, max));
const contains = (box, at) => at.x >= box.x && at.x <= box.x + box.w && at.y >= box.y && at.y <= box.y + box.h;
const donorSlot = (edit) => (DONOR_SLOTS.includes(Number(edit?.source_image)) ? Number(edit.source_image) : 2);

const transferTypes = ["auto", "object", "clothing", "hair", "face", "background", "texture", "style"];
const styleFocus = { overall: "Overall style", palette: "Palette", lighting: "Lighting", texture: "Brushwork & texture" };
const wholeImage = () => ({ x: 0, y: 0, w: 1, h: 1 });
const isWhole = box => box?.x === 0 && box.y === 0 && box.w === 1 && box.h === 1;
const isStyle = edit => edit?.action === "transfer" && edit.transfer_type === "style";
function inferredType(edit) {
  if (edit.transfer_type && edit.transfer_type !== "auto") return edit.transfer_type;
  const details = edit.description?.trim().toLowerCase() || "";
  const subject = edit.subject?.trim().toLowerCase() || details.match(/^(?:swap|change|replace|transfer|copy|match|use)\s+(?:the\s+)?(\w+)/)?.[1] || (!/\s/.test(details) ? details : "");
  if (/\b(hair|hairstyle|haircut|braid|ponytail|bangs|curls|wig)\b/.test(subject)) return "hair";
  return /\b(background|backdrop|scenery|setting|environment)\b/.test(subject) ? "background" : "object";
}

function incomplete(edit) {
  if (edit.action === "transfer" && !isBox(edit.target) && inferredType(edit) !== "background") return "needs destination";
  if (["add", "change"].includes(edit.action) && !edit.subject?.trim() && !edit.description?.trim()) return "needs instruction";
  if (["text", "replace", "recolor"].includes(edit.action) && !edit.description?.trim()) return "needs details";
  return "";
}

function editLabel(edit, showDonorIndex = false) {
  if (isStyle(edit)) {
    const scope = !isBox(edit.target) ? "needs destination" : isWhole(edit.target) ? "whole image" : "region";
    const focus = styleFocus[edit.style_focus] || styleFocus.overall;
    return `${edit.enabled === false ? "Off · " : ""}Style (Img ${donorSlot(edit)}) · ${focus} · ${scope}`;
  }
  const title = edit.action === "change"
    ? edit.description?.trim() || edit.subject?.trim() || "Needs an instruction"
    : edit.subject?.trim() || "Untitled";
  const prefix = edit.action === "transfer" && (showDonorIndex || donorSlot(edit) > 2)
    ? `${actions[edit.action].label} (Img ${donorSlot(edit)})`
    : actions[edit.action].label;
  const issue = incomplete(edit);
  const suffix = issue ? " · " + issue : edit.action === "transfer" && !isBox(edit.target) ? " · full bg" : "";
  return `${edit.enabled === false ? "Off · " : ""}${prefix} · ${title}${suffix}`;
}

const stylesheet = document.createElement("link");
stylesheet.rel = "stylesheet";
stylesheet.href = new URL("./box_editor.css", import.meta.url).href;
document.head.append(stylesheet);

function element(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function button(text, click) {
  const el = element("button", "", text);
  el.type = "button";
  el.addEventListener("click", click);
  return el;
}

function label(text, control) {
  const el = element("label");
  el.append(element("span", "", text), control);
  return el;
}

function rectangle(a, b) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

function isBox(box) {
  return box && [box.x, box.y, box.w, box.h].every(Number.isFinite) && box.w > 0 && box.h > 0;
}

function completedTransfer(edit) {
  return edit.action === "transfer" && isBox(edit.source) && isBox(edit.target);
}

function restoreToBase(edit) {
  const { image, ...restored } = edit;
  if (image !== 2) return restored;
  if (completedTransfer(edit)) return { ...restored, source: edit.target, target: edit.source };
  return null;
}

function imageUrl({ filename, subfolder = "", type = "input" }) {
  return api.apiURL(`/view?${new URLSearchParams({ filename, subfolder, type })}`);
}

function previewRequest(url, attempt) {
  const request = new URL(url, document.baseURI);
  if (!request.pathname.endsWith("/view") || request.origin !== location.origin) return url;
  // Comfy's JPEG preview keeps both pixel dimensions. Fall back to the original on the last try.
  if (attempt < 2 && /\.png$/i.test(request.searchParams.get("filename")) && !request.searchParams.has("preview")) {
    request.searchParams.set("preview", "jpeg;88");
  }
  if (attempt) request.searchParams.set("retry", String(Date.now()));
  return request.href;
}

function widgetValue(node, name) {
  return node.widgets?.find((widget) => widget.name === name)?.value;
}

function loadImageUrl(node) {
  const path = widgetValue(node, "image");
  if (typeof path !== "string" || !path) return "";
  const annotation = path.match(/ \[(input|output|temp)\]$/);
  const type = annotation?.[1] || (node.type === "LoadImageOutput" ? "output" : "input");
  const filename = annotation ? path.slice(0, annotation.index) : path;
  const pieces = filename.replaceAll("\\", "/").split("/");
  return imageUrl({ filename: pieces.pop(), subfolder: pieces.join("/"), type });
}

function resolvePreview(input) {
  const multiples = [];
  const seen = new Set();
  for (let source = input; source?.graph && !seen.has(source); source = source.getInputNode(0)) {
    seen.add(source);
    if (source.type === "LoadImage" || source.type === "LoadImageOutput") {
      return { url: loadImageUrl(source), multiples };
    }
    if (source.type === "Reroute") continue;
    if (source.type === "ResizeImageMaskNode" && widgetValue(source, "resize_type") === "stretch to multiple") {
      const multiple = Number(widgetValue(source, "resize_type.multiple"));
      if (!Number.isInteger(multiple) || multiple < 1) break;
      multiples.unshift(multiple);
      continue;
    }
    if (source.imgs?.[0]?.src) return { url: source.imgs[0].src, multiples };
    break;
  }
  return null;
}

function mountEditor(node, stateWidget, root) {
  const toolbar = element("div", "box-tools");
  const baseView = button("Image 1 · Base", () => switchView(1));
  const donorViews = new Map(DONOR_SLOTS.map((slot) => [slot, button(`Image ${slot}`, () => switchView(slot))]));
  const imageStatus = element("span", "box-image-status");
  const imageControls = element("div", "box-images");
  imageControls.append(baseView, ...donorViews.values(), imageStatus);
  const hint = element("div", "box-hint");
  const canvas = element("canvas", "box-canvas");
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "Draw and adjust edit regions on the reference image");
  const list = element("div", "box-list");
  const inspector = element("div", "box-inspector");
  const actionSelect = element("select");
  const boxSelect = element("select");
  boxSelect.append(new Option("Destination", "target"), new Option("Original", "source"));
  const boxField = label("Adjust", boxSelect);
  const sourceImageSelect = element("select");
  for (const slot of DONOR_SLOTS) sourceImageSelect.append(new Option(`Image ${slot}`, String(slot)));
  const sourceImageField = label("Source image", sourceImageSelect);
  const subjectInput = element("input");
  subjectInput.placeholder = "e.g. the red mug";
  const subjectField = label("Subject", subjectInput);
  const descriptionInput = element("textarea");
  descriptionInput.rows = 2;
  const descriptionField = label("Edit details", descriptionInput);
  const instructions = element("input");
  instructions.placeholder = "Optional instructions for the whole image";
  const advanced = element("details", "box-advanced");
  const metrics = element("div", "box-metrics");
  const numbers = {};
  for (const [key, title] of Object.entries({ scale: "Scale %", x: "X (px)", y: "Y (px)", w: "Width (px)", h: "Height (px)" })) {
    const input = element("input");
    input.type = "number";
    input.step = "1";
    input.min = key === "x" || key === "y" ? "0" : "1";
    numbers[key] = input;
    metrics.append(label(title, input));
  }
  const metricStatus = element("div", "box-hint");
  const previousEdits = element("div", "box-previous");
  advanced.append(element("summary", "", "Advanced"), metrics, metricStatus, previousEdits);
  const context = canvas.getContext("2d");
  let state = { edits: [], instructions: "", previous_edits: [] };
  let view = 1;
  let lastDonor = 2;
  let mode = "move";
  let selected = -1;
  let part = "target";
  let gesture;
  let drawNext = false;
  const queuedPreviews = new Map();
  let background;
  let referenceUrl = "";
  let imageLoadFailed = false;
  let imageArea;
  let history = [];
  let future = [];
  const photos = new Map();
  const zooms = new Map();
  let inspection;
  let inspectTimer, lastRequest, retired = false;
  const overlay = element("canvas");
  const stage = element("div", "box-stage");
  const peer = element("canvas", "box-canvas box-peer");
  peer.title = "Click to activate this image";
  const report = element("div", "box-status");
  const preview = element("details", "box-advanced");
  const captions = element("pre", "box-caption");
  const crops = element("div", "box-crops");
  preview.append(element("summary", "", "Prompt & reference crops"), crops, captions);
  const dialog = element("dialog", "box-editor-dialog");
  const host = root.parentElement;
  const typeSelect = element("select");
  for (const kind of transferTypes) typeSelect.append(new Option(kind[0].toUpperCase() + kind.slice(1), kind));
  const typeField = label("Transfer type", typeSelect);
  const focusSelect = element("select");
  for (const [value, title] of Object.entries(styleFocus)) focusSelect.append(new Option(title, value));
  const focusField = label("Style focus", focusSelect);
  function useWhole(key) {
    const edit = state.edits[selected];
    if (!isStyle(edit)) return;
    const before = stateWidget.value;
    edit[key] = wholeImage();
    showEdit(selected, key);
    commit(before);
  }
  const fullSource = button("Use full reference", () => useWhole("source"));
  const fullTarget = button("Apply to whole image", () => useWhole("target"));
  const options = element("div", "box-metrics");
  function field(container, title, type, max) {
    const input = element("input");
    input.type = type;
    if (type === "number") {
      input.min = "0";
      input.max = String(max);
      input.placeholder = "Auto";
    }
    input.addEventListener("keydown", event => event.stopPropagation());
    container.append(label(title, input));
    return input;
  }
  const enabled = field(options, "Enabled", "checkbox");
  const locked = field(options, "Lock ratio", "checkbox");
  const includeMask = field(options, "In mask", "checkbox");
  const expand = field(options, "Grow px", "number", 2048);
  const feather = field(options, "Fade px", "number", 2048);
  const cropOptions = element("div", "box-metrics");
  const padding = field(cropOptions, "Crop padding %", "number", 100);
  padding.placeholder = "12";
  const individual = field(cropOptions, "Separate crops · wire all 4 outputs", "checkbox");
  advanced.append(cropOptions);
  const viewTools = element("div", "box-tools");
  const split = button("Side by side", () => { split.classList.toggle("active"); refresh(); layout(); });
  const maskToggle = button("Mask", () => { maskToggle.classList.toggle("active"); refresh(); });
  const reset = button("Fit", () => { zooms.delete(view); draw(); });
  const fullscreen = button("Expand", () => {
    if (dialog.open) return dialog.close();
    host.style.height = root.offsetHeight + "px";
    document.body.append(dialog);
    dialog.append(root);
    dialog.showModal();
    fullscreen.textContent = "Back to node";
    layout();
  });
  dialog.addEventListener("close", () => {
    host.append(root);
    host.style.height = "";
    fullscreen.textContent = "Expand";
    dialog.remove();
    layout();
  });
  viewTools.append(split, maskToggle, reset, fullscreen, element("span", "box-hint", "Wheel to zoom · Alt-drag to pan · Arrows to nudge"));
  stage.append(canvas, peer);
  function changeOption(input, key, global = false) {
    input.addEventListener("change", () => {
      const target = global ? state : state.edits[selected];
      if (!target) return;
      const before = stateWidget.value;
      if (input.type === "checkbox") target[key] = input.checked;
      else if (input.type === "number") {
        if (input.value === "") delete target[key];
        else target[key] = Math.round(clamp(input.valueAsNumber, Number(input.max)));
      } else target[key] = input.value;
      commit(before);
    });
  }
  changeOption(enabled, "enabled");
  changeOption(locked, "lock_ratio");
  changeOption(includeMask, "include_mask");
  changeOption(expand, "expand");
  changeOption(feather, "feather");
  changeOption(typeSelect, "transfer_type");
  changeOption(focusSelect, "style_focus");
  changeOption(padding, "crop_padding", true);
  changeOption(individual, "individual_crops", true);

  function inputAt(image) {
    const slot = node.findInputSlot(image === 1 ? "image" : `image_${image}`);
    return node.graph && slot >= 0 ? node.getInputNode(slot) : null;
  }

  function connectedDonors() {
    return DONOR_SLOTS.filter((slot) => Boolean(inputAt(slot)));
  }

  function defaultDonor() {
    if (view >= 2 && inputAt(view)) return view;
    if (inputAt(lastDonor)) return lastDonor;
    return connectedDonors()[0] || 2;
  }

  function switchView(image) {
    view = image;
    if (image >= 2) lastDonor = image;
    const active = state.edits[selected];
    if (active?.action === "transfer" && (image === 1 || image === donorSlot(active))) {
      part = image === 1 ? "target" : "source";
    } else if (image >= 2) {
      selected = -1;
      if (connectedDonors().length > 0) mode = "transfer";
    }
    refresh();
  }

  function showEdit(index, key) {
    drawNext = false;
    const edit = state.edits[index];
    selected = index;
    const srcSlot = edit.action === "transfer" ? donorSlot(edit) : 1;
    part = key || (edit.action === "transfer" && view === srcSlot ? "source" : hasDestination(edit.action) ? "target" : "source");
    view = edit.action === "transfer" && part === "source" ? srcSlot : 1;
    if (view >= 2) lastDonor = view;
    refresh();
  }

  function loadState(serialized) {
    drawNext = false;
    try {
      const parsed = JSON.parse(serialized);
      const edits = Array.isArray(parsed?.edits) ? parsed.edits.filter((edit) => Object.hasOwn(actions, edit?.action) && isBox(edit.source)) : [];
      const previous = Array.isArray(parsed?.previous_edits) ? parsed.previous_edits.filter((edit) => Object.hasOwn(actions, edit?.action)) : [];
      const latest = edits.findLast(completedTransfer);
      const direction = latest ? latest.image ?? 1 : parsed?.output_image ?? 1;
      const active = [];
      for (const edit of edits) {
        if (typeof edit.subject !== "string") edit.subject = "";
        if (typeof edit.description !== "string") edit.description = "";
        if (edit.action === "transfer") edit.source_image = donorSlot(edit);
        if (hasDestination(edit.action) && !isBox(edit.target)) edit.target = edit.action === "transfer" ? null : { ...edit.source };
        if (edit.action === "change" && !edit.description.trim() && edit.subject.trim()) {
          edit.description = edit.subject;
          edit.subject = "";
        }
        const restored = restoreToBase(edit);
        if ((edit.image ?? 1) === direction && restored) active.push(restored);
        else previous.push(edit);
      }
      state = { edits: active, instructions: parsed?.instructions || "", previous_edits: previous, crop_padding: parsed?.crop_padding, individual_crops: !!parsed?.individual_crops };
    } catch {
      state = { edits: [], instructions: "", previous_edits: [] };
    }
    view = 1;
    mode = "move";
    selected = state.edits.length === 1 ? 0 : -1;
    part = state.edits.length === 1 && !hasDestination(state.edits[0].action) ? "source" : "target";
    instructions.value = state.instructions;
    refresh();
  }

  function save() {
    stateWidget.value = JSON.stringify(state);
    scheduleInspection();
    node.setDirtyCanvas?.(true, true);
  }

  function remember(before) {
    if (typeof before !== "string" || before === stateWidget.value) return;
    history.push({ value: before, index: selected, key: part });
    future = [];
    redo.disabled = true;
    if (history.length > 30) history.shift();
    undo.disabled = false;
  }

  function commit(before) {
    save();
    remember(before);
    refresh();
  }

  function replay(from, to) {
    if (!from.length || gesture) return;
    to.push({ value: stateWidget.value, index: selected, key: part });
    const { value, index, key } = from.pop();
    loadState(value);
    if (state.edits[index]) showEdit(index, hasDestination(state.edits[index].action) ? key : "source");
    save();
  }
  const undo = button("Undo", () => replay(history, future));
  const redo = button("Redo", () => replay(future, history));
  const duplicate = button("Duplicate", () => {
    if (selected < 0) return;
    const before = stateWidget.value;
    const copy = structuredClone(state.edits[selected]);
    const box = copy.target || copy.source;
    box.x = clamp(box.x + 0.03, 1 - box.w);
    box.y = clamp(box.y + 0.03, 1 - box.h);
    state.edits.push(copy);
    showEdit(state.edits.length - 1);
    commit(before);
  });
  const discard = button("Delete edit", () => {
    if (selected < 0) return;
    const before = stateWidget.value;
    state.edits.splice(selected, 1);
    selected = -1;
    commit(before);
  });
  for (const [action, { label: name }] of Object.entries(actions)) {
    const tool = button(name, () => {
      drawNext = true;
      mode = action;
      selected = -1;
      view = action === "transfer" ? defaultDonor() : 1;
      refresh();
    });
    tool.dataset.action = action;
    toolbar.append(tool);
    actionSelect.append(new Option(name, action));
  }
  const styleTool = button("Style Transfer", () => {
    const before = stateWidget.value;
    const slot = defaultDonor();
    lastDonor = slot;
    state.edits.push({ action: "transfer", transfer_type: "style", style_focus: "overall",
      source_image: slot, subject: "", description: "", source: wholeImage(), target: wholeImage() });
    showEdit(state.edits.length - 1, "target");
    commit(before);
  });
  toolbar.append(styleTool, undo, redo);
  inspector.append(label("Action", actionSelect), boxField, sourceImageField, typeField, focusField, fullSource, fullTarget, subjectField, descriptionField, options, duplicate, discard);
  root.append(imageControls, toolbar, viewTools, stage, hint, report, list, inspector, instructions, advanced, preview);

  function refreshHint() {
    const edit = state.edits[selected];
    if (!edit) {
      if (view >= 2) hint.textContent = mode === "transfer" ? `Draw around the object on Image ${view}.` : `Choose Transfer to mark an object from Image ${view}.`;
      else if (mode === "transfer") hint.textContent = `Draw a source box on Image ${defaultDonor()} first.`;
      else hint.textContent = actions[mode].hint;
    } else if (isStyle(edit)) {
      const area = part === "source" ? "style reference" : "destination";
      hint.textContent = isWhole(edit[part])
        ? `Using the entire ${area}. Drag to select a smaller region.`
        : `Adjust the ${area} box or Shift-drag to redraw it.`;
    } else if (edit.action === "transfer" && part === "target" && !edit.target) {
      hint.textContent = inferredType(edit) === "background" ? "Full background. Draw to limit the area." : "Draw the destination box on Image 1 where the object should appear.";
    } else if (edit.action === "transfer") {
      hint.textContent = part === "source" ? `Adjust the object box on Image ${donorSlot(edit)}.` : "Adjust the placement box on Image 1.";
    } else if (edit.action === "resize" && part === "target") {
      const width = Math.round(100 * edit.target.w / edit.source.w);
      const height = Math.round(100 * edit.target.h / edit.source.h);
      hint.textContent = `Pull a corner to resize. Target is ${width}% wide and ${height}% tall.`;
    } else if (edit.action === "move" && part === "target") {
      hint.textContent = "Drag the destination box to move the object. Shift-drag draws another box.";
    } else if (edit.action === "change" && !edit.description?.trim() && !edit.subject?.trim()) {
      hint.textContent = "Enter an instruction to include this box in the edit.";
    } else {
      hint.textContent = "Drag the box or pull a corner. Shift-drag draws another box.";
    }
  }

  function refresh() {
    const edit = state.edits[selected];
    const donors = connectedDonors();
    const multiDonor = donors.length > 1;
    refreshImageControls();
    refreshHint();
    for (const tool of toolbar.querySelectorAll("[data-action]")) {
      tool.setAttribute("aria-pressed", String(!edit && mode === tool.dataset.action));
    }
    undo.disabled = !history.length;
    redo.disabled = !future.length;
    split.disabled = !donors.length;
    peer.hidden = split.disabled || !split.classList.contains("active");
    canvas.style.order = view === 1 ? "0" : "2";
    peer.style.order = "1";
    padding.value = state.crop_padding ?? "";
    individual.checked = !!state.individual_crops;
    scheduleInspection();
    list.replaceChildren(...state.edits.map((item, index) => {
      const row = button(editLabel(item, multiDonor), () => showEdit(index));
      row.dataset.editIndex = index;
      row.setAttribute("aria-pressed", String(index === selected));
      return row;
    }));
    inspector.hidden = !edit;
    if (edit) {
      actionSelect.value = edit.action;
      typeField.hidden = edit.action !== "transfer";
      typeSelect.value = edit.transfer_type || "auto";
      focusField.hidden = fullSource.hidden = fullTarget.hidden = !isStyle(edit);
      focusSelect.value = edit.style_focus || "overall";
      fullSource.disabled = isWhole(edit.source);
      fullTarget.disabled = isWhole(edit.target);
      enabled.checked = edit.enabled !== false;
      locked.checked = !!edit.lock_ratio;
      includeMask.checked = edit.include_mask !== false;
      includeMask.parentElement.hidden = edit.action === "protect";
      expand.value = edit.expand ?? "";
      feather.value = edit.feather ?? "";
      actionSelect.querySelector('option[value="transfer"]').disabled = edit.action !== "transfer";
      for (const option of actionSelect.options) {
        if (option.value !== "transfer") option.disabled = edit.action === "transfer";
      }
      boxField.hidden = !hasDestination(edit.action);
      boxSelect.value = part;
      boxSelect.options[1].textContent = edit.action === "transfer" ? "Source" : "Original";
      const isChange = edit.action === "change";
      const isTransfer = edit.action === "transfer";
      sourceImageField.hidden = !isTransfer || (donors.length <= 1 && donorSlot(edit) === 2);
      if (isTransfer) {
        const currentSlot = donorSlot(edit);
        sourceImageSelect.value = String(currentSlot);
        for (const option of sourceImageSelect.options) {
          const slot = Number(option.value);
          option.disabled = !donors.includes(slot) && slot !== currentSlot;
        }
      }
      subjectField.firstElementChild.textContent = isChange ? "Subject (optional)" : "Subject";
      descriptionField.firstElementChild.textContent = isChange ? "Change instruction" : "Edit details";
      if (edit.action === "text") subjectField.firstElementChild.textContent = "Original text (optional)";
      subjectInput.value = edit.subject || "";
      subjectInput.placeholder = edit.action === "add" ? "e.g. a yellow book" : isTransfer ? "e.g. the striped scarf" : "e.g. the red mug";
      descriptionInput.value = edit.description || "";
      descriptionInput.placeholder = isChange
        ? "e.g. Make the mug matte blue"
        : isTransfer
          ? "Optional details, e.g. match the golden waves"
          : "Optional details for this edit";
      const detailName = { replace: "Replacement", recolor: "New color", text: "Exact new text" }[edit.action];
      if (detailName) {
        descriptionField.firstElementChild.textContent = detailName;
        descriptionInput.placeholder = detailName;
      }
      descriptionField.hidden = edit.action === "protect";
      if (isStyle(edit)) {
        subjectField.firstElementChild.textContent = "Reference detail (optional)";
        subjectInput.placeholder = "e.g. the watercolor sky";
        descriptionField.firstElementChild.textContent = "Style notes (optional)";
        descriptionInput.placeholder = "e.g. Use soft washes and fine ink outlines";
      }
    }
    previousEdits.hidden = state.previous_edits.length === 0;
    previousEdits.replaceChildren(element("div", "box-hint", "Previous edits"), ...state.previous_edits.map((item, index) => {
      const row = button(`Restore ${editLabel(item, multiDonor)}`, () => {
        const restored = restoreToBase(item);
        if (!restored) return;
        const before = stateWidget.value;
        state.previous_edits.splice(index, 1);
        state.edits.push(restored);
        showEdit(state.edits.length - 1, hasDestination(restored.action) ? "target" : "source");
        commit(before);
      });
      row.disabled = !restoreToBase(item);
      row.title = row.disabled ? "Saved on the old Image 2 canvas" : "Add this earlier edit to Image 1";
      return row;
    }));
    refreshImage();
    if (inspection) showInspection();
    else draw();
  }

  function refreshImageControls() {
    const donors = connectedDonors();
    const usedDonors = new Set(state.edits.filter((item) => item.action === "transfer").map(donorSlot));
    const visibleDonors = DONOR_SLOTS.filter((slot) => donors.includes(slot) || usedDonors.has(slot));
    imageControls.hidden = visibleDonors.length === 0;
    baseView.setAttribute("aria-pressed", String(view === 1));
    for (const [slot, btn] of donorViews) {
      const visible = visibleDonors.includes(slot);
      btn.hidden = !visible;
      btn.textContent = visibleDonors.length === 1 ? `Image ${slot} · Object reference` : `Image ${slot} · Ref`;
      btn.setAttribute("aria-pressed", String(view === slot));
    }
    const active = state.edits[selected];
    const shownDonor = active?.action === "transfer" ? donorSlot(active) : view >= 2 ? view : defaultDonor();
    imageStatus.textContent = `Image ${shownDonor} → Image 1`;
    const transfer = toolbar.querySelector('[data-action="transfer"]');
    transfer.disabled = donors.length === 0;
    styleTool.disabled = transfer.disabled;
    styleTool.title = styleTool.disabled ? "Connect a style reference to image_2 through image_5" : "Use the selected reference to restyle Image 1";
    transfer.title = donors.length > 0 ? actions.transfer.hint : "Connect image_2..image_5 to transfer an object";
  }

  actionSelect.addEventListener("change", () => {
    const edit = state.edits[selected];
    const before = stateWidget.value;
    edit.action = mode = actionSelect.value;
    if (hasDestination(edit.action)) edit.target ||= { ...edit.source };
    else delete edit.target;
    part = hasDestination(edit.action) ? "target" : "source";
    commit(before);
  });
  boxSelect.addEventListener("change", () => {
    part = boxSelect.value;
    const active = state.edits[selected];
    view = active?.action === "transfer" && part === "source" ? donorSlot(active) : 1;
    if (view >= 2) lastDonor = view;
    refresh();
  });
  sourceImageSelect.addEventListener("change", () => {
    const active = state.edits[selected];
    if (!active || active.action !== "transfer") return;
    const before = stateWidget.value;
    active.source_image = Number(sourceImageSelect.value);
    lastDonor = active.source_image;
    if (part === "source") view = active.source_image;
    commit(before);
  });

  function bindText(input, update) {
    let before;
    input.addEventListener("focus", () => { before = stateWidget.value; });
    input.addEventListener("input", () => {
      update(input.value);
      save();
    });
    input.addEventListener("change", () => remember(before));
    input.addEventListener("keydown", (event) => event.stopPropagation());
  }
  bindText(instructions, (value) => { state.instructions = value; });
  function updateEditText(key, value) {
    const edit = state.edits[selected];
    edit[key] = value;
    list.querySelector(`[data-edit-index="${selected}"]`).textContent = editLabel(edit, connectedDonors().length > 1);
    refreshHint();
  }
  bindText(subjectInput, (value) => updateEditText("subject", value));
  bindText(descriptionInput, (value) => updateEditText("description", value));

  function refreshNumbers() {
    if (!advanced.open) return;
    const edit = state.edits[selected];
    const box = edit?.[part];
    const scaleField = numbers.scale.parentElement;
    scaleField.hidden = edit?.action !== "resize" || part !== "target";
    const frame = imageArea;
    const canEdit = Boolean(frame && box);
    const sizeLocked = edit?.action === "move" && part === "target";
    const horizontalScale = canEdit && !scaleField.hidden ? 100 * box.w / edit.source.w : 0;
    const verticalScale = canEdit && !scaleField.hidden ? 100 * box.h / edit.source.h : 0;
    numbers.scale.placeholder = canEdit && Math.abs(horizontalScale - verticalScale) >= 1 ? "Mixed" : "";
    for (const [key, input] of Object.entries(numbers)) {
      input.disabled = !canEdit || (sizeLocked && (key === "w" || key === "h"));
      if (input === document.activeElement) continue;
      if (!canEdit) input.value = "";
      else if (key === "scale") input.value = numbers.scale.placeholder ? "" : Math.round(horizontalScale);
      else input.value = Math.round(box[key] * (["x", "w"].includes(key) ? frame.imageWidth : frame.imageHeight));
    }
    metricStatus.textContent = canEdit ? `Image ${view} · ${frame.imageWidth} × ${frame.imageHeight} px` : "Select a box to edit its coordinates.";
  }

  function changeNumber(key, value) {
    const edit = state.edits[selected];
    const box = edit?.[part];
    if (!box || !imageArea || !Number.isFinite(value)) return;
    const before = stateWidget.value;
    if (key === "scale") {
      const factor = Math.min(Math.max(0.01, value / 100), 1 / edit.source.w, 1 / edit.source.h);
      const w = edit.source.w * factor;
      const h = edit.source.h * factor;
      edit.target = { w, h, x: clamp(box.x + (box.w - w) / 2, 1 - w), y: clamp(box.y + (box.h - h) / 2, 1 - h) };
    } else {
      const horizontal = key === "x" || key === "w";
      const axisSize = horizontal ? imageArea.imageWidth : imageArea.imageHeight;
      const [offset, length] = horizontal ? ["x", "w"] : ["y", "h"];
      const input = Math.round(value) / axisSize;
      if (edit.lock_ratio && key === length) {
        const factor = Math.min((1 - box.x) / box.w, (1 - box.y) / box.h, Math.max(1 / axisSize, input) / box[key]);
        box.w *= factor;
        box.h *= factor;
      } else box[key] = key === offset ? clamp(input, 1 - box[length]) : Math.max(1 / axisSize, clamp(input, 1 - box[offset]));
    }
    commit(before);
  }

  for (const [key, input] of Object.entries(numbers)) {
    input.addEventListener("change", () => changeNumber(key, input.valueAsNumber));
    input.addEventListener("blur", refreshNumbers);
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") input.blur();
    });
  }
  advanced.addEventListener("toggle", refreshNumbers);

  function visibleBoxes(edit, image) {
    const sourceSide = edit.action === "transfer" ? donorSlot(edit) : 1;
    const boxes = [];
    if (edit.source && sourceSide === image) boxes.push("source");
    if (edit.target && image === 1) boxes.push("target");
    return boxes;
  }

  function drawBox(box, color, editable, dashed, name, handles = editable) {
    const x = imageArea.x + box.x * imageArea.w;
    const y = imageArea.y + box.y * imageArea.h;
    const w = box.w * imageArea.w;
    const h = box.h * imageArea.h;
    context.save();
    context.strokeStyle = context.fillStyle = color;
    context.lineWidth = editable ? 2 : 1.5;
    context.setLineDash(dashed ? [5, 4] : []);
    context.globalAlpha = 0.15;
    if (view !== 1 || !maskToggle.classList.contains("active")) context.fillRect(x, y, w, h);
    context.globalAlpha = 1;
    context.strokeRect(x, y, w, h);
    if (name && h >= 19) {
      context.font = "11px system-ui";
      const textWidth = context.measureText(name).width + 8;
      if (w >= textWidth + 2) {
        context.fillRect(x + 1, y + 1, textWidth, 16);
        context.fillStyle = "#142125";
        context.fillText(name, x + 5, y + 12);
      }
    }
    if (handles && w >= 4 && h >= 4) {
      const size = Math.min(6, w / 3, h / 3);
      context.fillStyle = color;
      for (const cx of [x, x + w]) {
        for (const cy of [y, y + h]) context.fillRect(cx - size / 2, cy - size / 2, size, size);
      }
    }
    context.restore();
  }

  function draw() {
    drawPeer();
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const pixelsWide = Math.round(width * scale);
    const pixelsHigh = Math.round(height * scale);
    if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
      canvas.width = pixelsWide;
      canvas.height = pixelsHigh;
    }
    context.setTransform(scale, 0, 0, scale, 0, 0);
    context.fillStyle = "#101517";
    context.fillRect(0, 0, width, height);
    imageArea = null;
    if (!background) {
      context.textAlign = "center";
      context.font = "12px system-ui";
      context.fillStyle = "#a8bac1";
      let message = "Connect the image you want to edit";
      if (imageLoadFailed) message = "Image failed to load. Click here to retry.";
      else if (referenceUrl) message = "Loading reference image…";
      else if (inputAt(view)) message = "Run the upstream nodes to create this image";
      context.fillText(message, width / 2, height / 2);
      context.textAlign = "start";
      refreshNumbers();
      return;
    }
    const { width: imageWidth, height: imageHeight } = photos.get(view);
    const z = zooms.get(view) || { scale: 1, x: 0, y: 0 };
    const fit = Math.min((width - 14) / imageWidth, (height - 14) / imageHeight) * z.scale;
    const w = fit * imageWidth, h = fit * imageHeight;
    const limitX = Math.max(0, (w - width) / 2 + 7), limitY = Math.max(0, (h - height) / 2 + 7);
    z.x = Math.max(-limitX, Math.min(limitX, z.x));
    z.y = Math.max(-limitY, Math.min(limitY, z.y));
    imageArea = { x: (width - w) / 2 + z.x, y: (height - h) / 2 + z.y, w, h, imageWidth, imageHeight };
    context.drawImage(background, imageArea.x, imageArea.y, w, h);
    if (inspection && view === 1 && maskToggle.classList.contains("active")) context.drawImage(overlay, imageArea.x, imageArea.y, w, h);
    state.edits.forEach((edit, index) => {
      if (index === selected || edit.enabled === false) return;
      for (const key of visibleBoxes(edit, view)) {
        drawBox(edit[key], edit.action === "protect" ? "#d1a0ff" : key === "source" ? "#f2b76c" : "#72d9cc", false, key === "source" && hasDestination(edit.action), "");
      }
    });
    const active = state.edits[selected];
    if (active) {
      const paired = hasDestination(active.action);
      const keys = visibleBoxes(active, view);
      if (keys[0] === part && keys.length === 2) keys.reverse();
      for (const key of keys) {
        const name = key === "target" ? "Destination" : active.action === "transfer" ? "Source" : paired ? "Original" : actions[active.action].label;
        drawBox(active[key], active.enabled === false ? "#999" : active.action === "protect" ? "#d1a0ff" : key === "source" ? "#f2b76c" : "#72d9cc", part === key, key === "source" && paired, name, part === key && (key === "source" || active.action !== "move"));
      }
    }
    if (gesture?.type === "draw") drawBox(rectangle(gesture.start, gesture.end), "#72d9cc", false, false, "");
    refreshNumbers();
  }

  function point(event) {
    const bounds = canvas.getBoundingClientRect();
    const x = (event.clientX - bounds.left) * canvas.clientWidth / bounds.width;
    const y = (event.clientY - bounds.top) * canvas.clientHeight / bounds.height;
    return { x: (x - imageArea.x) / imageArea.w, y: (y - imageArea.y) / imageArea.h };
  }

  function hitBox(box, at, allowResize = true) {
    const radiusX = Math.min(7 / imageArea.w, box.w / 3);
    const radiusY = Math.min(7 / imageArea.h, box.h / 3);
    const horizontal = [[box.x, "left"], [box.x + box.w, "right"]];
    const vertical = [[box.y, "top"], [box.y + box.h, "bottom"]];
    const xEdge = horizontal.find(([edge]) => Math.abs(at.x - edge) < radiusX);
    const yEdge = vertical.find(([edge]) => Math.abs(at.y - edge) < radiusY);
    if (allowResize && xEdge && yEdge) return { horizontal: xEdge[1], vertical: yEdge[1] };
    if (contains(box, at)) return {};
    return null;
  }

  function pickBox(at, image) {
    let best = null;
    let area = Infinity;
    for (let index = state.edits.length - 1; index >= 0; index -= 1) {
      const edit = state.edits[index];
      if (edit.enabled === false) continue;
      for (const key of visibleBoxes(edit, image).reverse()) {
        const box = edit[key];
        if (contains(box, at) && box.w * box.h < area) {
          best = { index, key };
          area = box.w * box.h;
        }
      }
    }
    return best;
  }

  canvas.addEventListener("wheel", event => {
    if (!imageArea || gesture) return;
    event.preventDefault();
    event.stopPropagation();
    const at = point(event);
    const old = zooms.get(view) || { scale: 1, x: 0, y: 0 };
    const scale = Math.max(1, Math.min(16, old.scale * Math.exp(-event.deltaY * 0.002)));
    zooms.set(view, { scale, x: old.x + (at.x - 0.5) * imageArea.w * (1 - scale / old.scale),
      y: old.y + (at.y - 0.5) * imageArea.h * (1 - scale / old.scale) });
    draw();
  }, { passive: false });
  canvas.addEventListener("pointerdown", (event) => {
    if (imageLoadFailed && event.button === 0) {
      photos.delete(view);
      refreshImage();
      return;
    }
    if (event.button !== 0 || !imageArea || gesture) return;
    const at = point(event);
    const image = view;
    if (event.altKey) {
      gesture = { type: "pan", pointerId: event.pointerId, start: at };
      canvas.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    let active = state.edits[selected];
    const waitingForTarget = active?.action === "transfer" && part === "target" && !active.target && image === 1;
    let key = active && visibleBoxes(active, image).includes(part) ? part : null;
    const backdrop = active?.action === "transfer" && inferredType(active) === "background" && image === 1;
    if (!drawNext && !waitingForTarget && !event.shiftKey && (backdrop || !(key && contains(active[key], at)))) {
      const other = pickBox(at, image);
      if (other && (other.index !== selected || other.key !== key)) {
        showEdit(other.index, other.key);
        active = state.edits[selected];
        key = other.key;
      }
    }
    const redrawStyle = isStyle(active) && isWhole(active[part]);
    const hit = !redrawStyle && !waitingForTarget && key && !event.shiftKey && hitBox(active[key], at, active.action !== "move" || key === "source");
    const clampedAt = { x: clamp(at.x), y: clamp(at.y) };
    const nearImage = at.x >= -0.04 && at.x <= 1.04 && at.y >= -0.04 && at.y <= 1.04;
    if (hit) {
      gesture = { type: "adjust", key, box: { ...active[key] }, start: at, ...hit };
    } else if (nearImage) {
      if (!active && (mode === "transfer" ? view < 2 : view !== 1)) return;
      const canReplaceTransfer = active?.action === "transfer" && (
        (part === "target" && view === 1) || (part === "source" && view === donorSlot(active))
      );
      gesture = { type: "draw", start: clampedAt, end: clampedAt, replace: canReplaceTransfer ? part : null };
    } else {
      return;
    }
    gesture.before = stateWidget.value;
    gesture.pointerId = event.pointerId;
    canvas.setPointerCapture(event.pointerId);
    canvas.focus();
    event.preventDefault();
  });

  function adjustBox(at) {
    const { start, box, horizontal, vertical } = gesture;
    const dx = at.x - start.x;
    const dy = at.y - start.y;
    if (!horizontal) {
      return { ...box, x: clamp(box.x + dx, 1 - box.w), y: clamp(box.y + dy, 1 - box.h) };
    }
    const minWidth = Math.min(box.w, 1 / imageArea.imageWidth);
    const minHeight = Math.min(box.h, 1 / imageArea.imageHeight);
    const right = box.x + box.w;
    const bottom = box.y + box.h;
    const left = horizontal === "left" ? clamp(box.x + dx, right - minWidth) : box.x;
    const top = vertical === "top" ? clamp(box.y + dy, bottom - minHeight) : box.y;
    const x2 = horizontal === "right" ? Math.max(box.x + minWidth, clamp(right + dx)) : right;
    const y2 = vertical === "bottom" ? Math.max(box.y + minHeight, clamp(bottom + dy)) : bottom;
    if (state.edits[selected].lock_ratio) {
      const maxW = horizontal === "left" ? right : 1 - box.x;
      const maxH = vertical === "top" ? bottom : 1 - box.y;
      const scale = Math.min(maxW / box.w, maxH / box.h, Math.max((x2 - left) / box.w, (y2 - top) / box.h));
      const w = box.w * scale, h = box.h * scale;
      return { x: horizontal === "left" ? right - w : box.x, y: vertical === "top" ? bottom - h : box.y, w, h };
    }
    return { x: left, y: top, w: x2 - left, h: y2 - top };
  }

  canvas.addEventListener("pointermove", (event) => {
    if (!gesture || !imageArea || event.pointerId !== gesture.pointerId) return;
    const at = point(event);
    if (gesture.type === "pan") {
      const z = zooms.get(view);
      if (!z) return;
      z.x += (at.x - gesture.start.x) * imageArea.w;
      z.y += (at.y - gesture.start.y) * imageArea.h;
    } else if (gesture.type === "draw") gesture.end = { x: clamp(at.x), y: clamp(at.y) };
    else {
      state.edits[selected][gesture.key] = adjustBox(at);
      refreshHint();
    }
    draw();
  });
  canvas.addEventListener("pointerup", (event) => {
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    const finished = gesture;
    gesture = null;
    if (finished.type === "pan") return;
    if (finished.type === "draw") {
      if (!imageArea) return;
      const box = rectangle(finished.start, finished.end);
      if (box.w * imageArea.w < 2 || box.h * imageArea.h < 2) {
        draw();
        return;
      }
      drawNext = false;
      if (finished.replace) {
        state.edits[selected][finished.replace] = box;
      } else {
        const action = view >= 2 ? "transfer" : (state.edits[selected]?.action || mode);
        const edit = { action, subject: "", description: "", source: box };
        if (action === "transfer") edit.source_image = view >= 2 ? view : defaultDonor();
        if (hasDestination(action) && action !== "transfer") edit.target = { ...box };
        state.edits.push(edit);
        selected = state.edits.length - 1;
        part = hasDestination(action) ? "target" : "source";
        view = 1;
      }
    }
    commit(finished.before);
  });
  canvas.addEventListener("pointercancel", () => {
    if (gesture?.type === "adjust") state.edits[selected][gesture.key] = gesture.box;
    gesture = null;
    refreshHint();
    draw();
  });
  canvas.addEventListener("keydown", (event) => {
    if (gesture) return;
    const delta = {ArrowUp: [0,-1], ArrowDown: [0,1], ArrowLeft: [-1,0], ArrowRight: [1,0]}[event.key];
    const box = state.edits[selected]?.[part];
    if (delta && box && imageArea) {
      const before = stateWidget.value;
      const step = event.shiftKey ? 10 : 1;
      box.x = clamp(box.x + delta[0] * step / imageArea.imageWidth, 1 - box.w);
      box.y = clamp(box.y + delta[1] * step / imageArea.imageHeight, 1 - box.h);
      commit(before);
    } else if (event.key === "Delete" || event.key === "Backspace") discard.click();
    else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") (event.shiftKey ? redo : undo).click();
    else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") redo.click();
    else return;
    event.preventDefault();
    event.stopPropagation();
  });

  function peerSlot() {
    const edit = state.edits[selected];
    return view !== 1 ? 1 : edit?.action === "transfer" ? donorSlot(edit) : defaultDonor();
  }

  peer.addEventListener("click", () => switchView(peerSlot()));

  function drawPeer() {
    if (peer.hidden || !peer.clientWidth) return;
    const slot = peerSlot();
    const photo = photos.get(slot);
    peer.width = peer.clientWidth * 2;
    peer.height = peer.clientHeight * 2;
    const ctx = peer.getContext("2d");
    ctx.fillStyle = "#101517";
    ctx.fillRect(0, 0, peer.width, peer.height);
    if (photo?.width) {
      const fit = Math.min((peer.width - 22) / photo.width, (peer.height - 22) / photo.height);
      const w = fit * photo.width, h = fit * photo.height;
      const x = (peer.width - w) / 2, y = (peer.height - h) / 2;
      ctx.drawImage(photo.img, x, y, w, h);
      if (slot === 1 && maskToggle.classList.contains("active") && inspection) ctx.drawImage(overlay, x, y, w, h);
      state.edits.forEach((edit, i) => {
        if (edit.enabled === false) return;
        for (const key of visibleBoxes(edit, slot)) {
          const b = edit[key];
          ctx.strokeStyle = edit.action === "protect" ? "#d1a0ff" : key === "source" ? "#f2b76c" : "#72d9cc";
          ctx.lineWidth = selected === i ? 5 : 2;
          ctx.strokeRect(x + b.x * w, y + b.y * h, w * b.w, h * b.h);
        }
      });
    }
    ctx.fillStyle = "#101517cc";
    ctx.fillRect(0, 0, 116, 36);
    ctx.fillStyle = "white";
    ctx.font = "22px system-ui";
    ctx.fillText("Image " + slot, 12, 26);
  }

  function renderOverlay(data) {
    const [w, h] = data.size;
    const scale = Math.min(1, 900 / Math.max(w, h));
    overlay.width = Math.max(1, Math.round(w * scale));
    overlay.height = Math.max(1, Math.round(h * scale));
    const ctx = overlay.getContext("2d");
    const pixels = ctx.createImageData(overlay.width, overlay.height);
    const rgba = pixels.data;
    for (const [regions, color] of [[data.regions, [32, 230, 195]], [data.protected, [190, 96, 255]]]) {
      for (const [x1, y1, x2, y2, margin] of regions) {
        const endY = Math.min(overlay.height, Math.ceil((y2 + margin) * scale));
        const endX = Math.min(overlay.width, Math.ceil((x2 + margin) * scale));
        for (let y = Math.max(0, Math.floor((y1 - margin) * scale)); y < endY; y++) {
          const py = Math.floor((y + 0.5) / scale);
          const fy = 1 - clamp(Math.max(y1 - py, py - y2 + 1) / (margin || 1));
          for (let x = Math.max(0, Math.floor((x1 - margin) * scale)); x < endX; x++) {
            const px = Math.floor((x + 0.5) / scale);
            const alpha = fy * (1 - clamp(Math.max(x1 - px, px - x2 + 1) / (margin || 1)));
            const offset = (y * overlay.width + x) * 4;
            if (!alpha || (rgba[offset] === color[0] && rgba[offset + 3] >= alpha * 130)) continue;
            rgba[offset] = color[0];
            rgba[offset + 1] = color[1];
            rgba[offset + 2] = color[2];
            rgba[offset + 3] = Math.round(alpha * 130);
          }
        }
      }
    }
    ctx.putImageData(pixels, 0, 0);
  }

  function showInspection() {
    if (!inspection) return;
    const info = inspection;
    const messages = [];
    const edits = state.edits.filter(e => e.enabled !== false);
    const waiting = edits.filter(incomplete).length;
    if (waiting) messages.push(waiting + " incomplete · skipped");
    if (edits.some(e => e.action === "protect") && !node.outputs?.[8]?.links?.length)
      messages.push("Connect protect_mask to Image Composite Masked after Snapback to restore protected pixels.");
    const boxes = edits.filter(e => e.action !== "protect" && !incomplete(e) && !(e.action === "transfer" && inferredType(e) === "background") && !(isStyle(e) && isWhole(e.target))).map(e => e.target || e.source);
    if (boxes.some((a, i) => boxes.slice(i + 1).some(b => Math.max(a.x,b.x) < Math.min(a.x+a.w,b.x+b.w) && Math.max(a.y,b.y) < Math.min(a.y+a.h,b.y+b.h))))
      messages.push("Overlapping edits");
    const active = state.edits[selected];
    if (active?.action === "transfer") messages.push("Transfer · " + inferredType(active));
    if (maskToggle.classList.contains("active")) messages.push("Teal = edit · purple = restore · Snapback also detects changes outside boxes");
    if (edits.some(e => e.action === "transfer" && e.include_mask !== false && inferredType(e) === "background" && (!e.target || e.target.w * e.target.h >= .85)))
      messages.push("Background fills most of the mask. Clear In mask to let Snapback detect background changes.");
    crops.replaceChildren();
    const outputIndex = {2: 3, 3: 5, 4: 6, 5: 7};
    for (const [output, ref] of Object.entries(info.references)) {
      const photo = photos.get(ref.slot);
      const labelText = "Image " + ref.slot + " → output " + output + " → prompt " + ref.prompt_image;
      if (!inputAt(ref.slot)) messages.push("Connect Image " + ref.slot);
      if (!node.outputs?.[outputIndex[output]]?.links?.length) messages.push("Wire transfer output " + output);
      if (state.individual_crops && ref.count > 1) messages.push("Image " + ref.slot + " shares a crop · check available outputs and cropping");
      const item = element("div");
      if (photo?.width && ref.size[0]) {
        const thumb = element("canvas");
        const [left, top, right, bottom] = ref.crop_norm;
        const ratio = 280 / Math.max(...ref.size);
        thumb.width = Math.max(1, Math.round(ref.size[0] * ratio));
        thumb.height = Math.max(1, Math.round(ref.size[1] * ratio));
        const iw = photo.img.naturalWidth, ih = photo.img.naturalHeight;
        thumb.getContext("2d").drawImage(photo.img, left * iw, top * ih, (right - left) * iw, (bottom - top) * ih, 0, 0, thumb.width, thumb.height);
        item.append(thumb);
      }
      item.append(element("div", "box-hint", labelText + (ref.size[0] ? " · " + ref.size.join(" × ") : " · awaiting preview")));
      crops.append(item);
    }
    report.textContent = [...new Set(messages)].join("  ·  ");
    report.hidden = !messages.length;
    captions.textContent = "Magic Prompt input\n" + info.magic + "\n\nDirect caption\n" + JSON.stringify(JSON.parse(info.caption), null, 2);
    if (maskToggle.classList.contains("active")) renderOverlay(info);
    draw();
  }

  function scheduleInspection() {
    const dimensions = {};
    for (const [slot, p] of photos) if (p.width) dimensions[slot] = [p.width, p.height];
    const body = JSON.stringify({ state: JSON.stringify(state), dimensions,
      crop: widgetValue(node, "crop_transfer_reference") ?? true, format: widgetValue(node, "caption_format") || "instruction_caption" });
    if (body === lastRequest) return;
    lastRequest = body;
    inspection = null;
    clearTimeout(inspectTimer);
    inspectTimer = setTimeout(async () => {
      try {
        const response = await api.fetchApi("/ideogram46/inspect", { method: "POST", headers: { "Content-Type": "application/json" }, body });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (retired || body !== lastRequest) return;
        inspection = data;
        showInspection();
      } catch {
        if (retired || body !== lastRequest) return;
        report.hidden = false;
        report.textContent = "Preview unavailable · restart ComfyUI and reload the page.";
        captions.textContent = "";
        crops.replaceChildren();
      }
    }, 170);
  }

  function loadPhoto(slot, photo, attempt = 0) {
    const img = new Image();
    photo.img = img;
    const current = () => !retired && photos.get(slot) === photo && photo.img === img;
    img.onload = () => {
      if (!current()) return;
      clearTimeout(photo.timer);
      photo.width = img.naturalWidth;
      photo.height = img.naturalHeight;
      for (const multiple of photo.multiples) {
        photo.width = Math.max(multiple, Math.floor(photo.width / multiple) * multiple);
        photo.height = Math.max(multiple, Math.floor(photo.height / multiple) * multiple);
      }
      refreshImage();
      if (slot !== view) draw();
    };
    img.onerror = () => {
      if (!current()) return;
      clearTimeout(photo.timer);
      img.onload = img.onerror = null;
      if (attempt < 2) {
        photo.timer = setTimeout(() => {
          if (current()) loadPhoto(slot, photo, attempt + 1);
        }, attempt === 0 ? 750 : 2500);
        return;
      }
      photo.failed = true;
      console.warn(`Ideogram Box Editor: Image ${slot} failed after three attempts.`);
      refreshImage();
      draw();
    };
    photo.timer = setTimeout(() => {
      if (current()) {
        img.onerror();
        img.removeAttribute("src");
      }
    }, 30000);
    img.src = previewRequest(photo.url, attempt);
  }

  function refreshImage() {
    if (retired) return;
    let changed = false;
    for (const slot of ALL_SLOTS) {
      const input = inputAt(slot);
      const queued = queuedPreviews.get(slot);
      const source = resolvePreview(input) || (queued?.input === input ? queued : null);
      const previous = photos.get(slot);
      if (!source?.url) {
        clearTimeout(previous?.timer);
        if (photos.delete(slot)) changed = true;
        continue;
      }
      const { url, multiples } = source;
      if (previous?.url === url && previous.multiples.join() === multiples.join()) continue;
      clearTimeout(previous?.timer);
      changed = true;
      zooms.delete(slot);
      const photo = { url, multiples };
      photos.set(slot, photo);
      loadPhoto(slot, photo);
    }
    const current = photos.get(view);
    const old = background;
    background = current?.width ? current.img : null;
    referenceUrl = current?.url || "";
    imageLoadFailed = !!current?.failed;
    scheduleInspection();
    if (changed || old !== background) draw();
  }

  const slotHeight = 214;
  let minimumWidgetHeight = 350;
  function layout() {
    if (!root.offsetHeight || !canvas.offsetHeight) return;
    if (dialog.open) {
      stage.style.height = Math.round(window.innerHeight * 0.55) + "px";
      refreshImage();
      draw();
      return;
    }
    const width = node.size[0] < 380 ? 440 : node.size[0];
    const controlsHeight = root.offsetHeight - canvas.offsetHeight;
    const minimumCanvasHeight = Math.max(260, Math.round(root.clientWidth * 0.68));
    minimumWidgetHeight = controlsHeight + minimumCanvasHeight;
    const height = Math.max(node.size[1], minimumWidgetHeight + slotHeight);
    if (width !== node.size[0] || height !== node.size[1]) {
      node.setSize([width, height]);
      node.setDirtyCanvas?.(true, true);
    }
    stage.style.height = `${height - slotHeight - controlsHeight}px`;
    refreshImage();
    draw();
  }

  const observer = new ResizeObserver(layout);
  observer.observe(root);
  let previewTimer;
  const visibility = new IntersectionObserver(([entry]) => {
    clearInterval(previewTimer);
    if (entry.isIntersecting || dialog.open) {
      refreshImage();
      previewTimer = setInterval(refreshImage, 350);
    }
  });
  visibility.observe(root);
  root.addEventListener("pointerenter", refreshImage);
  root.addEventListener("pointerdown", (event) => {
    if (event.button === 0) event.stopPropagation();
  });

  return {
    configure() {
      history = [];
      future = [];
      loadState(stateWidget.value);
      refreshImage();
    },
    connectionChanged() {
      for (const [image, preview] of queuedPreviews) {
        if (preview.input !== inputAt(image)) queuedPreviews.delete(image);
      }
      const donors = connectedDonors();
      if (donors.length === 0) {
        if (mode === "transfer") mode = "move";
        if (view >= 2) {
          view = 1;
          if (state.edits[selected]?.action === "transfer") part = "target";
        }
      } else if (view >= 2 && !inputAt(view)) {
        view = donors[0];
        lastDonor = view;
      }
      refresh();
    },
    showPreview(message) {
      for (const slot of ALL_SLOTS) {
        const name = slot === 1 ? "reference_preview" : `reference_preview_${slot}`;
        if (message?.[name]?.[0]) {
          queuedPreviews.set(slot, { input: inputAt(slot), url: imageUrl(message[name][0]), multiples: [] });
          if (photos.get(slot)?.failed) photos.delete(slot);
        }
      }
      refreshImage();
    },
    height: () => dialog.open ? host.offsetHeight : root.offsetHeight,
    minimumHeight: () => minimumWidgetHeight,
    layout,
    cleanup() {
      retired = true;
      clearTimeout(inspectTimer);
      if (dialog.open) dialog.close();
      dialog.remove();
      for (const photo of photos.values()) clearTimeout(photo.timer);
      photos.clear();
      observer.disconnect();
      visibility.disconnect();
      clearInterval(previewTimer);
      referenceUrl = "";
    },
  };
}

app.registerExtension({
  name: "Ideogram46.BoxEditor",
  nodeCreated(node) {
    if (node.comfyClass !== "Ideogram46BoxEditor") return;
    const stateWidget = node.widgets.find((widget) => widget.name === "editor_state");
    stateWidget.hidden = true;
    stateWidget.computeSize = () => [0, -4];
    const container = element("div");
    const root = element("div", "ideogram46-box-editor");
    container.append(root);
    const editor = mountEditor(node, stateWidget, root);
    node.addDOMWidget("box_editor", "Ideogram46BoxEditor", container, {
      serialize: false,
      hideOnZoom: false,
      getHeight: () => editor.height() || 365,
      getMinHeight: editor.minimumHeight,
    });
    const onResize = node.onResize;
    node.onResize = function (...args) {
      onResize?.apply(this, args);
      requestAnimationFrame(editor.layout);
    };
    const onConfigure = node.onConfigure;
    node.onConfigure = function (...args) {
      onConfigure?.apply(this, args);
      editor.configure();
    };
    const onExecuted = node.onExecuted;
    node.onExecuted = function (message) {
      onExecuted?.call(this, message);
      editor.showPreview(message);
    };
    const onConnectionsChange = node.onConnectionsChange;
    node.onConnectionsChange = function (...args) {
      onConnectionsChange?.apply(this, args);
      queueMicrotask(() => editor.connectionChanged());
    };
    const onRemoved = node.onRemoved;
    node.onRemoved = function (...args) {
      editor.cleanup();
      onRemoved?.apply(this, args);
    };
    editor.configure();
  },
});
