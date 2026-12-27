<script>
// Keep parsed PDF documents, rendered canvases, zoom/fit, and sheet selections alive while switching rooms or tabs
// (user 2026-12-22 #38933); entries are destroyed only when their tab closes or reloads via `release_office_cache`.
const office_view_cache = new Map();

export function release_office_cache(key) {
  const entry = key ? office_view_cache.get(key) : null;
  if (!entry) return;
  office_view_cache.delete(key);
  entry.pdf_viewer?.setDocument(null);
  entry.pdf_link_service?.setDocument(null, null);
  entry.pdf_viewer?.cleanup?.();
  entry.pdf_task?.destroy().catch(() => {});
  entry.pdf_container?.replaceChildren();
  entry.pdf_container = null;
}
</script>

<script setup>
/**
 * The file preview's read-only view of one Office document or PDF. The renderers load only when such a file opens:
 * docx-preview (Word), SheetJS (Excel) and @silurus/ooxml (PowerPoint) are separate modules under /office/ (built from
 * frontend/office/ with `--mode office`); PDF.js comes from /pdfjs/. Word and Excel content sits in frames without
 * scripts (same-origin only so the page can size them), so nothing in a file runs as this site; slides and PDF pages are drawn on canvases. The module and the
 * file's bytes load together, and the loading animation covers the content while it lays out at its real size.
 * `url` is a stream address of the computer's website, an attachment's address, or a Blob URL read through the relay.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import PreviewLoading from "./loading/PreviewLoading.vue";
import { attach_pinch_zoom } from "./pinch-zoom.js";
import { read_preview_bytes } from "./file-preview.js";
import { t } from './i18n.js';

// `scale` is the preview's size step for Word and Excel (1 = Word fitted to the width, Excel at its normal size).
// `zoomTarget` is the element in the preview's status row that receives the PDF zoom controls.
// `range` ({ length, read(begin, end) }) reads a PDF piece by piece instead of from `url` whole: the pages first shown
// need only their own parts, so a large PDF through the relay opens without waiting for all of it (2026-11-26).
const props = defineProps({ kind: { type: String, required: true }, url: { type: String, required: true }, cacheKey: { type: String, default: "" }, scale: { type: Number, default: 1 },
  range: { type: Object, default: null }, relayFallback: { type: Function, default: null }, cloudLoad: { type: Function, default: null },
  cloudLoading: { type: Boolean, default: false }, retry: { type: Function, default: null }, zoomTarget: { type: Object, default: null } });
const emit = defineEmits(["status"]);
const MODULES = { docx: "/office/docx.js", sheet: "/office/xlsx.js", slides: "/office/pptx.js", pdf: "/pdfjs/pdf.min.mjs" };
const LABELS = { docx: t('正在排版 Word 文档…'), sheet: t('正在读取表格…'), slides: t('正在绘制幻灯片…'), pdf: t('正在打开 PDF…') };
// The Word frame may be reached from this page to lay the document out, but runs no scripts of its own.
const DOCX_FRAME = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body></body></html>';
// Added after docx-preview has laid the document out, since it empties the style container it is given.
const DOCX_STYLE = "html,body{margin:0;background:#e9ebef}.docx-wrapper{background:#e9ebef!important;padding:12px!important;align-items:center}"
  + ".docx-wrapper>section.docx{margin-bottom:12px!important;box-shadow:0 2px 10px rgb(0 0 0/.15)}";
const SHEET_STYLE = "<meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><style>body{margin:0;font:13px/1.45 system-ui,sans-serif;color:#1f2328;background:#fff}"
  + "table{border-collapse:collapse}td,th{border:1px solid #d0d7de;padding:3px 8px;white-space:nowrap;vertical-align:top}"
  + "tr:first-child td{background:#f6f8fa;font-weight:600;position:sticky;top:0}</style>";
const PDF_VIEWER_MODULE = "/pdfjs/pdf_viewer.mjs";
const PDF_VIEWER_CSS = "/pdfjs/pdf_viewer.css";
const PDF_ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const PDF_ZOOM_MIN = PDF_ZOOM_STEPS[0];
const PDF_ZOOM_MAX = PDF_ZOOM_STEPS.at(-1);
// Wheel movement per zoom step: one notch of a mouse wheel, or a short trackpad pinch.
const PDF_WHEEL_STEP = 50;
// The size PDF.js asks a ranged PDF for at a time: each ask is one trip through the relay, so it is large.
const PDF_RANGE_CHUNK_BYTES = 512 * 1024;
// Slides have no size steps, so two fingers zoom them, up to this many times their fitted size.
const MAX_PINCH_ZOOM = 4;
const state = ref("loading"), error = ref(""), sheets = ref([]), sheet = ref(0);
const root = ref(null), docx_frame = ref(null), sheet_frame = ref(null), slides_host = ref(null), pdf_host = ref(null), frame_loaded = ref(false);
let viewer = null, pdf_task = null, pdf_document = null, resize_observer = null, version = 0;
let pdf_viewer = null, pdf_event_bus = null, pdf_link_service = null, pdf_container = null;
const on_pdf_scale_changing = ({ scale, presetValue }) => {
  pdf_zoom.value = scale;
  if (presetValue === "page-fit") pdf_fit.value = "page";
  else if (presetValue === "page-width") pdf_fit.value = "width";
};
let sheet_worker = null, cancel_sheet = null, pinch_zoom = 1, slides_fit = 1, detach_pinch = null;
// `pdf_fit` is "width" or "page" while the zoom follows the window, null once a level is chosen.
const pdf_zoom = ref(1), pdf_fit = ref("page");
// Start ready when the exact cached PDF and viewer stylesheet are already live, avoiding a dark loading-cover flash.
const initial_cached = props.cacheKey ? office_view_cache.get(props.cacheKey) : null;
if (initial_cached && initial_cached.kind === props.kind && initial_cached.url === props.url
    && props.kind === "pdf" && typeof document !== "undefined" && document.querySelector("style[data-pdfjs-viewer]")) {
  state.value = "ready";
  pdf_fit.value = initial_cached.pdf_fit;
  pdf_zoom.value = initial_cached.pdf_zoom;
}
let wheel_delta = 0, pdf_css_promise = null;
const zoom_items = computed(() => [
  [["width", t('适合宽度')], ["page", t('适合页面')]].map(([fit, label]) => ({ label, type: "checkbox", checked: pdf_fit.value === fit,
    onSelect: () => set_pdf_zoom(null, fit) })),
  PDF_ZOOM_STEPS.map((step) => ({ label: `${step * 100}%`, type: "checkbox", checked: !pdf_fit.value && Math.abs(pdf_zoom.value - step) < 0.005,
    onSelect: () => set_pdf_zoom(step) })),
]);

/** The file's bytes, for the renderers that take them rather than a URL. */
async function file_bytes() {
  return read_preview_bytes(props.url, response => response.arrayBuffer(), props.relayFallback);
}

/** Parse workbook bytes and build its tables in a worker, leaving the preview controls responsive. */
function read_sheets() {
  const worker = sheet_worker = new Worker(MODULES.sheet, { type: "module" });
  const result = new Promise((resolve, reject) => {
    cancel_sheet = () => reject(new Error(t('已关闭表格')));
    worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.sheets);
    worker.onerror = (event) => reject(new Error(event.message || t('表格解析失败')));
    file_bytes().then((data) => worker.postMessage(data, [data])).catch(reject);
  });
  return result.finally(() => {
    worker.terminate();
    if (sheet_worker === worker) { sheet_worker = null; cancel_sheet = null; }
  });
}

/** Fit the Word pages to the frame's width (a phone shows the whole page), then apply the chosen size step. */
function fit_docx() {
  const frame = docx_frame.value, wrapper = frame?.contentDocument?.querySelector(".docx-wrapper");
  const page = wrapper?.querySelector("section.docx");
  if (!page) return;
  wrapper.style.zoom = "";
  wrapper.style.zoom = String(Math.min(1, frame.clientWidth / (page.offsetWidth + 24)) * props.scale);
}

/** Size the sheet's table by the chosen step; the frame runs no scripts but is same-origin so it can be reached. */
function scale_sheet() {
  const body = sheet_frame.value?.contentDocument?.body;
  if (body) body.style.zoom = String(props.scale);
}

/** Lay out a Word document inside its frame; links open in a new tab instead of inside the preview. */
async function show_docx(module, data, run) {
  // A new frame first reports its blank page as loaded; only its own load event means the srcdoc page is in.
  if (!frame_loaded.value) await new Promise(resolve => { const stop = watch(frame_loaded, () => { stop(); resolve(); }); });
  if (run !== version) return;
  const document = docx_frame.value.contentDocument;
  document.body.replaceChildren();
  await module.render_docx(data, document.body, document.head);
  if (run !== version) return;
  const style = document.createElement("style");
  style.textContent = DOCX_STYLE;
  document.head.append(style);
  document.addEventListener("click", (event) => {
    const link = event.target.closest?.("a[href]");
    if (!link) return;
    event.preventDefault();
    if (/^https?:/i.test(link.href)) window.open(link.href, "_blank", "noopener,noreferrer");
  });
  fit_docx();
  resize_observer = new ResizeObserver(fit_docx);
  resize_observer.observe(docx_frame.value);
}

/** Load PDF.js viewer styles once through fetch so SW and no-SW verified asset loaders intercept it. */
function ensure_pdf_viewer_css() {
  if (document.querySelector("style[data-pdfjs-viewer]")) return Promise.resolve();
  if (!pdf_css_promise) {
    pdf_css_promise = fetch(PDF_VIEWER_CSS).then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    }).then((css) => {
      if (document.querySelector("style[data-pdfjs-viewer]")) return;
      const style = document.createElement("style");
      style.dataset.pdfjsViewer = "1";
      style.textContent = css.replace(/url\(images\//g, "url(/pdfjs/images/");
      document.head.append(style);
    }).catch((err) => {
      pdf_css_promise = null;
      throw err;
    });
  }
  return pdf_css_promise;
}

/** The PDF.js scale preset string matching `pdf_fit`. */
function pdf_preset(fit) {
  return fit === "width" ? "page-width" : fit === "page" ? "page-fit" : null;
}

/** The next zoom level up (`direction` 1) or down (-1) from the current zoom. */
function step_zoom(direction) {
  const zoom = pdf_zoom.value;
  return direction > 0 ? PDF_ZOOM_STEPS.find((step) => step > zoom + 0.001) ?? PDF_ZOOM_MAX
    : PDF_ZOOM_STEPS.findLast((step) => step < zoom - 0.001) ?? PDF_ZOOM_MIN;
}

/** Update the PDF.js viewer zoom or fit preset; PDFViewer handles text layer, canvas redraw, and scroll anchoring. */
function set_pdf_zoom(zoom, fit = null) {
  pdf_fit.value = fit;
  if (!pdf_viewer) return;
  const preset = pdf_preset(fit);
  if (preset) {
    pdf_viewer.currentScaleValue = preset;
    return;
  }
  const clamped = Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, zoom ?? pdf_zoom.value));
  if (Math.abs(clamped - pdf_viewer.currentScale) < 0.001) return;
  pdf_viewer.currentScale = clamped;
}

/** Ctrl + wheel (and a trackpad pinch, which browsers report the same way) steps the PDF zoom instead of the page's. */
function wheel_pdf(event) {
  if (!event.ctrlKey || state.value !== "ready") return;
  event.preventDefault();
  wheel_delta += event.deltaY;
  if (Math.abs(wheel_delta) < PDF_WHEEL_STEP) return;
  const direction = wheel_delta < 0 ? 1 : -1;
  wheel_delta = 0;
  set_pdf_zoom(step_zoom(direction), null);
}

/** Have the deck viewer draw its slides at a new zoom, relative to the size it fitted them to. */
async function zoom_slides(zoom) {
  if (pinch_zoom === 1) slides_fit = viewer.getScale();
  await viewer.setScale(slides_fit * zoom);
  pinch_zoom = viewer.getScale() / slides_fit;
}

/** The element that scrolls the PDF pages or the slides, once they are shown. */
function pinch_scroller() {
  if (state.value !== "ready") return null;
  if (props.kind === "pdf") return pdf_container;
  if (props.kind !== "slides" || !viewer) return null;
  return [...slides_host.value.querySelectorAll("*")].find((item) => /auto|scroll/.test(getComputedStyle(item).overflowY)) || null;
}

function observe_pdf(host) {
  // While the zoom follows the window, docking, undocking or resizing it refits the pages.
  let last_width = host.clientWidth, last_height = host.clientHeight;
  resize_observer = new ResizeObserver(() => {
    const width = host.clientWidth, height = host.clientHeight;
    if (width <= 0 || height <= 0 || (width === last_width && height === last_height)) return;
    last_width = width;
    last_height = height;
    const preset = pdf_preset(pdf_fit.value);
    if (pdf_viewer && preset) {
      pdf_viewer.currentScaleValue = preset;
    }
  });
  resize_observer.observe(host);
}

const import_asset = (path) => (window.__CODISCUSS_IMPORT_ASSET__ ? window.__CODISCUSS_IMPORT_ASSET__(path) : import(/* @vite-ignore */ path));

/** Mount PDF.js's official PDFViewer with native text selection, link handling, lazy rendering, and crisp HiDPI zoom. */
async function show_pdf(module, data, run) {
  module.GlobalWorkerOptions.workerSrc = window.__CODISCUSS_RESOLVE_ASSET_URL__
    ? await window.__CODISCUSS_RESOLVE_ASSET_URL__("/pdfjs/pdf.worker.min.mjs")
    : "/pdfjs/pdf.worker.min.mjs";
  globalThis.pdfjsLib = module;
  const [, viewer_module] = await Promise.all([
    ensure_pdf_viewer_css(),
    import_asset(PDF_VIEWER_MODULE),
  ]);
  if (run !== version) return;
  pdf_task = module.getDocument({ ...(props.range ? pdf_range_source(module) : { data }), cMapUrl: "/pdfjs/cmaps/", cMapPacked: true, standardFontDataUrl: "/pdfjs/standard_fonts/",
    wasmUrl: "/pdfjs/wasm/", iccUrl: "/pdfjs/iccs/", isEvalSupported: false, enableXfa: false });
  pdf_document = await pdf_task.promise;
  if (run !== version) return;
  await nextTick();
  const host = pdf_host.value;
  if (!host || run !== version) return;
  const container = document.createElement("div");
  container.className = "pdf-viewer-container";
  container.tabIndex = 0;
  const viewer_el = document.createElement("div");
  viewer_el.className = "pdfViewer";
  container.append(viewer_el);
  host.replaceChildren(container);

  const event_bus = new viewer_module.EventBus();
  const link_service = new viewer_module.PDFLinkService({
    eventBus: event_bus,
    externalLinkTarget: 2, // LinkTarget.BLANK
    externalLinkRel: "noopener noreferrer",
  });
  const official_viewer = new viewer_module.PDFViewer({
    container,
    viewer: viewer_el,
    eventBus: event_bus,
    linkService: link_service,
    textLayerMode: 1, // TextLayerMode.ENABLE
    annotationMode: 1, // AnnotationMode.ENABLE (read-only links/annotations)
    annotationEditorMode: -1, // AnnotationEditorType.DISABLE
    imageResourcesPath: "/pdfjs/images/",
    enableDetailCanvas: true,
    enableSelectionRendering: true,
  });
  link_service.setViewer(official_viewer);
  pdf_container = container;
  pdf_event_bus = event_bus;
  pdf_link_service = link_service;
  pdf_viewer = official_viewer;

  event_bus.on("scalechanging", on_pdf_scale_changing);
  event_bus.on("pagesinit", () => {
    if (run !== version) return;
    official_viewer.currentScaleValue = pdf_preset(pdf_fit.value) || String(pdf_zoom.value);
    pdf_zoom.value = official_viewer.currentScale || pdf_zoom.value;
    state.value = "ready";
  });

  link_service.setDocument(pdf_document, null);
  official_viewer.setDocument(pdf_document);
  observe_pdf(host);
}

/** Restore a cached PDFViewer container, document, zoom/fit mode, and scroll offset without reloading. */
async function restore_pdf(entry, run) {
  if (!document.querySelector("style[data-pdfjs-viewer]")) {
    await ensure_pdf_viewer_css();
  }
  if (run !== version) {
    office_view_cache.set(props.cacheKey, entry);
    return;
  }
  pdf_task = entry.pdf_task;
  pdf_document = entry.pdf_document;
  pdf_viewer = entry.pdf_viewer;
  pdf_event_bus = entry.pdf_event_bus;
  pdf_link_service = entry.pdf_link_service;
  pdf_container = entry.pdf_container;
  pdf_fit.value = entry.pdf_fit;
  pdf_zoom.value = entry.pdf_zoom;
  pdf_event_bus?.on("scalechanging", on_pdf_scale_changing);
  if (!pdf_host.value) await nextTick();
  if (run !== version || !pdf_host.value) {
    pdf_event_bus?.off("scalechanging", on_pdf_scale_changing);
    office_view_cache.set(props.cacheKey, entry);
    pdf_task = pdf_document = pdf_viewer = pdf_event_bus = pdf_link_service = pdf_container = null;
    return;
  }
  const host = pdf_host.value;
  host.replaceChildren(entry.pdf_container);
  observe_pdf(host);
  const preset = pdf_preset(pdf_fit.value);
  const same_size = entry.hostWidth > 0 && entry.hostHeight > 0
    && host.clientWidth === entry.hostWidth && host.clientHeight === entry.hostHeight;
  if (preset && !same_size && host.clientWidth > 0 && host.clientHeight > 0) {
    pdf_viewer.currentScaleValue = preset;
  }
  entry.pdf_container.scrollLeft = entry.scrollLeft || 0;
  entry.pdf_container.scrollTop = entry.scrollTop || 0;
  state.value = "ready";
}

/** PDF.js options reading the PDF through `props.range`, only the parts the shown pages need. */
function pdf_range_source(module) {
  const { length, read } = props.range;
  const transport = new module.PDFDataRangeTransport(length, null);
  transport.requestDataRange = (begin, end) => {
    read(begin, end).then((chunk) => transport.onDataRange(begin, chunk)).catch(() => transport.abort());
  };
  return { range: transport, rangeChunkSize: PDF_RANGE_CHUNK_BYTES, disableAutoFetch: true, disableStream: true };
}

/** Draw a deck's slides in one scrolling view; it fits the slides to the container's width itself. */
async function show_slides(module, run, data) {
  await nextTick();
  const mounted = await module.mount_pptx(slides_host.value, data ?? props.url);
  if (run !== version) { mounted.destroy(); return; }
  viewer = mounted;
}

function save_cache() {
  if (!props.cacheKey || state.value !== "ready") return false;
  if (props.kind === "pdf" && pdf_document && pdf_viewer && pdf_container) {
    office_view_cache.set(props.cacheKey, {
      kind: "pdf",
      url: props.url,
      pdf_task,
      pdf_document,
      pdf_viewer,
      pdf_event_bus,
      pdf_link_service,
      pdf_container,
      pdf_fit: pdf_fit.value,
      pdf_zoom: pdf_zoom.value,
      scrollLeft: pdf_container.scrollLeft,
      scrollTop: pdf_container.scrollTop,
      hostWidth: pdf_host.value?.clientWidth || 0,
      hostHeight: pdf_host.value?.clientHeight || 0,
    });
    return true;
  }
  if (props.kind === "sheet" && sheets.value.length) {
    office_view_cache.set(props.cacheKey, {
      kind: "sheet",
      url: props.url,
      sheets: sheets.value,
      sheet: sheet.value,
    });
    return true;
  }
  return false;
}

function release(keep_pdf = false) {
  cancel_sheet?.();
  sheet_worker?.terminate();
  sheet_worker = cancel_sheet = null;
  if (typeof viewer?.destroy === "function") viewer.destroy();
  pdf_event_bus?.off("scalechanging", on_pdf_scale_changing);
  // PDF.js tears a document down through the task that loaded it unless kept alive for room/tab switching.
  if (!keep_pdf) {
    pdf_viewer?.setDocument(null);
    pdf_link_service?.setDocument(null, null);
    pdf_viewer?.cleanup?.();
    pdf_task?.destroy().catch(() => {});
  }
  resize_observer?.disconnect();
  viewer = pdf_task = pdf_document = pdf_viewer = pdf_event_bus = pdf_link_service = pdf_container = resize_observer = null;
  pinch_zoom = 1;
  pdf_host.value?.replaceChildren();
}

async function render() {
  const run = ++version;
  release();
  error.value = "";
  const cached = props.cacheKey ? office_view_cache.get(props.cacheKey) : null;
  if (cached && (cached.kind !== props.kind || cached.url !== props.url)) {
    release_office_cache(props.cacheKey);
  } else if (cached) {
    office_view_cache.delete(props.cacheKey);
    if (props.kind === "pdf") {
      await restore_pdf(cached, run);
      return;
    }
    if (props.kind === "sheet") {
      sheets.value = cached.sheets;
      sheet.value = cached.sheet;
      state.value = "ready";
      return;
    }
  }
  state.value = "loading";
  sheets.value = [];
  try {
    if (props.kind === "sheet") {
      const result = await read_sheets();
      if (run === version) { sheets.value = result; sheet.value = 0; if (!result.length) state.value = "ready"; }
      return;
    }
    // The renderer and the file come in parallel; the deck viewer reads its URL itself.
    const reads_url = (props.kind === "slides" && !props.relayFallback) || (props.kind === "pdf" && props.range);
    const [module, data] = await Promise.all([import_asset(MODULES[props.kind]), reads_url ? null : file_bytes()]);
    if (run !== version) return;
    if (props.kind === "docx") await show_docx(module, data, run);
    else if (props.kind === "pdf") await show_pdf(module, data, run);
    else await show_slides(module, run, data);
    if (run === version) state.value = "ready";
  } catch (failure) {
    if (run !== version) return;
    state.value = "failed";
    error.value = failure?.message || String(failure);
  }
}

watch(state, status => emit("status", status), { immediate: true });
watch(() => [props.kind, props.url, props.range, props.relayFallback], render, { immediate: true });
watch(() => props.scale, () => (props.kind === "docx" ? fit_docx() : scale_sheet()));
onMounted(() => {
  detach_pinch = attach_pinch_zoom(root.value, props.kind === "pdf"
    ? { scroller: pinch_scroller, get_zoom: () => pdf_zoom.value, min_zoom: PDF_ZOOM_MIN, max_zoom: PDF_ZOOM_MAX, set_zoom: (zoom) => set_pdf_zoom(zoom) }
    : { scroller: pinch_scroller, get_zoom: () => pinch_zoom, max_zoom: MAX_PINCH_ZOOM, set_zoom: zoom_slides });
});
onBeforeUnmount(() => { version++; detach_pinch?.(); const kept = save_cache(); release(kept && props.kind === "pdf"); });
</script>

<template>
  <div ref="root" class="office-viewer">
    <iframe v-if="kind === 'docx'" ref="docx_frame" class="office-viewer-frame" sandbox="allow-same-origin" referrerpolicy="no-referrer" :srcdoc="DOCX_FRAME" :title="t('Word 文档预览')" @load="frame_loaded = true"></iframe>
    <template v-else-if="kind === 'sheet'">
      <div class="office-viewer-sheet-bar">
        <nav class="office-viewer-sheets" :aria-label="t('工作表')">
          <button v-for="(item, index) in sheets" :key="item.name" type="button" :aria-pressed="sheet === index" @click="sheet !== index && (state = 'loading', sheet = index)">{{ item.name }}</button>
        </nav>
        <span class="office-viewer-sheet-info">
          <UPopover v-if="sheets[sheet]?.cut" :content="{ align: 'end', sideOffset: 4 }">
            <UButton icon="i-lucide-info" size="xs" variant="ghost" color="neutral" :aria-label="t('只显示前 5000 行；完整内容请下载后查看。表格只显示数值与合并单元格，不含样式与图表。')" />
            <template #content><p class="office-viewer-note">{{ t('只显示前 5000 行；完整内容请下载后查看。表格只显示数值与合并单元格，不含样式与图表。') }}</p></template>
          </UPopover>
        </span>
      </div>
      <iframe v-if="sheets.length" ref="sheet_frame" :key="sheet" class="office-viewer-frame" sandbox="allow-same-origin" referrerpolicy="no-referrer" :srcdoc="SHEET_STYLE + (sheets[sheet]?.html || '')" :title="t('表格预览')" @load="scale_sheet(); state = 'ready'"></iframe>
    </template>
    <div v-else-if="kind === 'pdf'" ref="pdf_host" class="office-viewer-pages" :aria-label="t('PDF 页面')" @wheel="wheel_pdf"></div>
    <Teleport v-if="kind === 'pdf' && state === 'ready' && zoomTarget" :to="zoomTarget"><span class="office-viewer-zoom">
      <UButton icon="i-lucide-zoom-out" color="neutral" variant="ghost" size="xs" :title="t('缩小页面')" :aria-label="t('缩小页面')" :disabled="pdf_zoom <= PDF_ZOOM_MIN" @click="set_pdf_zoom(step_zoom(-1))" />
      <UDropdownMenu :items="zoom_items" :content="{ side: 'top', sideOffset: 6 }" :ui="{ content: 'channel-menu' }">
        <UButton class="office-viewer-zoom-value" color="neutral" variant="ghost" size="xs" :label="`${Math.round(pdf_zoom * 100)}%`" :title="t('显示比例')" :aria-label="t('显示比例')" />
      </UDropdownMenu>
      <UButton icon="i-lucide-zoom-in" color="neutral" variant="ghost" size="xs" :title="t('放大页面')" :aria-label="t('放大页面')" :disabled="pdf_zoom >= PDF_ZOOM_MAX" @click="set_pdf_zoom(step_zoom(1))" />
    </span></Teleport>
    <div v-else ref="slides_host" class="office-viewer-slides"></div>
    <Transition name="office-viewer-fade">
      <PreviewLoading v-if="state === 'loading'" class="office-viewer-cover" :cloud="cloudLoading" :label="cloudLoading ? t('正在通过云盘加速打开…') : LABELS[kind]" />
    </Transition>
    <div v-if="state === 'failed'" class="office-viewer-cover office-viewer-failed"><UIcon name="i-lucide-circle-alert" /><p>{{ t('无法预览这个文件：{value1}。可能是加密、损坏，或旧版 .doc / .ppt 格式；请下载后用本机软件打开。', { value1: error }) }}</p><UButton :label="t('重试')" icon="i-lucide-refresh-cw" color="neutral" variant="soft" @click="retry ? retry() : render()" /><UButton v-if="cloudLoad" :label="t('通过云盘打开')" color="neutral" variant="outline" size="sm" @click="cloudLoad" /></div>
  </div>
</template>

<style scoped>
/* The preview body lays its child out in a row: without flex and width the frames fall back to 300 pixels. */
.office-viewer { position: relative; display: flex; flex: 1; flex-direction: column; width: 100%; min-width: 0; height: 100%; min-height: 0; }
.office-viewer-frame { flex: 1; width: 100%; min-height: 0; border: 0; background: #fff; }
.office-viewer-slides { flex: 1; width: 100%; min-height: 0; }
/* PDF.js's PDFViewer requires a positioned, scrollable container inside a relative host. */
.office-viewer-pages { position: relative; flex: 1; width: 100%; min-height: 0; overflow: hidden; background: #e9ebef; }
.office-viewer-pages :deep(.pdf-viewer-container) { position: absolute; inset: 0; overflow: auto; scrollbar-gutter: stable; outline: none; }
.office-viewer-pages :deep(.pdfViewer .page) { margin: 12px auto; border: 0; box-shadow: 0 2px 10px rgb(0 0 0 / .15); }
/* Sits in the preview's 26px status row, so the buttons are trimmed to its height. */
.office-viewer-zoom { display: flex; align-items: center; gap: 0; height: 22px; }
.office-viewer-zoom :deep(button) { height: 22px; padding-block: 0; font-size: 11.5px; }
.office-viewer-zoom-value { justify-content: center; min-width: 48px; font-variant-numeric: tabular-nums; }
.office-viewer-cover { position: absolute; inset: 0; z-index: 1; background: var(--ui-bg); }
.office-viewer-failed { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; align-content: center; justify-content: center; padding: 24px; color: var(--ui-text-muted); font-size: 13px; }
.office-viewer-failed p { margin: 0; max-width: 520px; flex: 1 1 min(420px, calc(100% - 36px)); min-width: 0; overflow-wrap: anywhere; }
.office-viewer-failed > button { flex: none; white-space: nowrap; }
.office-viewer-sheet-bar { display: flex; flex: 0 0 36px; align-items: center; gap: 4px; padding: 0 8px; border-bottom: 1px solid var(--ui-border); }
.office-viewer-sheets { display: flex; flex: 1; min-width: 0; gap: 4px; overflow-x: auto; scrollbar-width: none; }
.office-viewer-sheet-info { display: flex; flex: 0 0 28px; justify-content: center; }
.office-viewer-sheets button { flex-shrink: 0; padding: 2px 10px; border-radius: 4px; color: var(--ui-text-muted); font-size: 12px; }
.office-viewer-sheets button[aria-pressed="true"] { color: var(--ui-text-highlighted); background: var(--ui-bg-accented); }
.office-viewer-note { max-width: min(320px, 85vw); margin: 0; padding: 8px 10px; color: var(--ui-text-muted); font-size: 12px; }
.office-viewer-fade-leave-active { transition: opacity .25s ease; }
.office-viewer-fade-leave-to { opacity: 0; }
</style>
