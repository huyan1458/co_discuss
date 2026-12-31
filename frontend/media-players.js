/**
 * Registers the Video.js 10 (Apache-2.0) video and audio players once, when the workspace loads: the file preview
 * (MediaViewer.vue) and message attachments (web/app.js `attachment_markup`) both use them.
 *
 * The players fall back to the default locale without an i18n provider. Register the Chinese pack only for a Chinese
 * interface; otherwise keep the built-in English. The provider would bundle all of its 50-odd lazily loaded packs into this
 * single-file build (see `videojs_single_locale` in vite.config.mjs). This must run at module load, not in a
 * component's setup, or players shown before any preview opens would stay in English.
 */
import { DEFAULT_LOCALE, registerI18n } from "@videojs/core/i18n";
import zh_cn from "@videojs/html/i18n/locales/zh-CN";
import { locale, t } from "./i18n.js";
import "@videojs/html/video/player";
import "@videojs/html/video/skin";
import "@videojs/html/audio/player";
import "@videojs/html/audio/skin";

const FULLSCREEN_IDLE_MS = 2000;
const POINTER_WAKE_PX = 6;
const MANUAL_HIDE_WAKE_PX = 24;
const MANUAL_HIDE_GRACE_MS = 350;
const HIDE_SHORTCUT_KEY = "h";
const SVG_NS = "http://www.w3.org/2000/svg";

// The audio skin draws its loading spinner on a translucent layer over the play button, so the pause icon shows through
// the spinner. The skin lives in a shadow root that page styles cannot reach, so the rule joins the skin's own stylesheet.
const AUDIO_BUFFERING_RULE = ".audio-play-button:has(.audio-play-button-buffering-indicator[data-visible]) .media-button-icon { opacity: 0; }";
// A video in a message shows its controls only while the pointer is over it or focus is inside, even when paused, so a
// paused attachment does not cover the picture. Touch screens have no hover and keep the skin's own behaviour; the file
// preview keeps its controls too. In fullscreen (the skin's inner media-container) the player no longer matches :hover,
// so the rule would leave the controls unclickable; fullscreen keeps the skin's own show-on-move, hide-when-idle behaviour.
const ATTACHMENT_VIDEO_CONTROLS_RULE = "@media (hover: hover) { :host(.attachment-player:not(:hover):not(:focus-within)) .media-container:not(:fullscreen) :is(.video-controls-primary, .video-controls-secondary, .video-controls-backdrop) { opacity: 0; pointer-events: none; } }";
// Desktop fullscreen adds a collapse button (hidden outside fullscreen and on coarse touch pointers) and supports hiding
// the controls bar cleanly even while paused or when synthetic pointermove events fire on hit-test changes.
const FULLSCREEN_COLLAPSE_RULES = [
  ".video-controls-collapse-button { display: none !important; }",
  "@media (hover: hover) and (pointer: fine) { .media-container:fullscreen .video-controls-collapse-button { display: grid !important; } }",
  ".media-container:fullscreen[data-controls-collapsed] :is(.video-controls-content, .video-controls-primary, .video-controls-secondary, .video-controls-backdrop) { opacity: 0 !important; pointer-events: none !important; }",
  ".media-container:fullscreen[data-controls-collapsed] .video-controls-content { translate: 0 var(--media-hidden-offset); scale: var(--media-hidden-scale) var(--media-hidden-scale); transition-duration: var(--media-duration-controls); }",
  "@media (pointer: fine) { .media-container:fullscreen[data-controls-collapsed] { cursor: none; } }",
];

if (locale === "zh-CN") registerI18n(DEFAULT_LOCALE, zh_cn);
// Let attachment audio cards theme the pill inside the shadow root (dark channel theme sets these custom properties).
const ATTACHMENT_AUDIO_THEME_RULE = ":host(.attachment-player) .media-container { "
  + "--media-controls: var(--attachment-audio-controls, light-dark(oklch(100% 0 0 / .5), oklch(0% 0 0 / .4))); "
  + "--media-foreground: var(--attachment-audio-foreground, light-dark(oklch(0% 0 0), oklch(100% 0 0))); "
  + "--media-controls-foreground: var(--attachment-audio-foreground, light-dark(oklch(0% 0 0), oklch(100% 0 0))); "
  + "--media-popover: var(--attachment-audio-controls, light-dark(oklch(100% 0 0 / .5), oklch(0% 0 0 / .4))); "
  + "--media-popover-foreground: var(--attachment-audio-foreground, light-dark(oklch(0% 0 0), oklch(100% 0 0))); "
  + "--media-surface-border: var(--attachment-audio-surface-border, oklch(0% 0 0 / .05)); "
  + "--media-shadow-surface: var(--attachment-audio-shadow, 0 1px 3px 0 oklch(0% 0 0 / .15), 0 1px 2px -1px oklch(0% 0 0 / .15)); "
  + "--media-primary: var(--attachment-audio-primary, var(--media-accent-color, var(--media-foreground))); "
  + "--media-ring: var(--attachment-audio-foreground, var(--media-foreground)); "
  + "}";
const audio_skin_styles = customElements.get("audio-skin")?.styles;
audio_skin_styles?.insertRule?.(AUDIO_BUFFERING_RULE, audio_skin_styles.cssRules.length);
audio_skin_styles?.insertRule?.(ATTACHMENT_AUDIO_THEME_RULE, audio_skin_styles.cssRules.length);
const video_skin_styles = customElements.get("video-skin")?.styles;
video_skin_styles?.insertRule?.(ATTACHMENT_VIDEO_CONTROLS_RULE, video_skin_styles.cssRules.length);
for (const rule of FULLSCREEN_COLLAPSE_RULES) {
  video_skin_styles?.insertRule?.(rule, video_skin_styles.cssRules.length);
}
// While a message's video loads on request, its poster stays and the player's own spinner gives way to the page's label
// (attachment_media_status in web/app.js), so one indicator shows over the picture rather than a spinner on the text.
video_skin_styles?.insertRule?.(":host([data-media-loading]) .media-poster { opacity: 1; }", video_skin_styles.cssRules.length);
video_skin_styles?.insertRule?.(":host([data-media-loading]) .media-buffering-indicator { display: none !important; }", video_skin_styles.cssRules.length);
video_skin_styles?.insertRule?.(":host(.attachment-player) .media-container { background-color: var(--attachment-video-surface, var(--media-background)); }", video_skin_styles.cssRules.length);

/** Whether an interactive popup or slider drag inside the video skin should keep controls visible. */
function has_active_overlay(shadow_root) {
  return Boolean(shadow_root.querySelector(
    "media-menu[data-open], media-volume-popover[data-open], media-time-slider[data-dragging], media-volume-slider[data-dragging]",
  ));
}

/** Whether a keyboard event originated inside an editable form field. */
function is_editable_event(event) {
  return event.composedPath().some(
    (node) => node instanceof HTMLElement && node.matches("input, textarea, select, [contenteditable='true']"),
  );
}

/** Build the fullscreen-only button that collapses the desktop control bar on demand. */
function create_collapse_button() {
  const label = t("收起播放条 (H)");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "media-button video-controls-collapse-button";
  button.setAttribute("aria-label", label);
  button.title = label;
  const icon = document.createElementNS(SVG_NS, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("fill", "none");
  icon.setAttribute("stroke", "currentColor");
  icon.setAttribute("stroke-width", "2");
  icon.setAttribute("stroke-linecap", "round");
  icon.setAttribute("stroke-linejoin", "round");
  icon.setAttribute("aria-hidden", "true");
  icon.classList.add("media-button-icon-base");
  const chevron = document.createElementNS(SVG_NS, "polyline");
  chevron.setAttribute("points", "6 9 12 15 18 9");
  icon.append(chevron);
  button.append(icon);
  return button;
}

/** Attach desktop fullscreen auto-hide filtering and manual collapse controls to one `<video-skin>`. */
function wire_fullscreen_controls(skin) {
  const shadow_root = skin.shadowRoot;
  const container = shadow_root?.querySelector("media-container");
  if (!shadow_root || !container) return null;

  let collapse_button = shadow_root.querySelector(".video-controls-collapse-button");
  if (!collapse_button) {
    const secondary = shadow_root.querySelector(".video-controls-secondary");
    const fullscreen_button = secondary?.querySelector("media-fullscreen-button");
    if (secondary && fullscreen_button) {
      collapse_button = create_collapse_button();
      secondary.insertBefore(collapse_button, fullscreen_button);
    }
  }

  const controller = new AbortController();
  const { signal } = controller;
  let idle_timer = 0;
  let hidden_reason = "";
  let hidden_at = 0;
  let last_x = NaN;
  let last_y = NaN;
  let hide_x = NaN;
  let hide_y = NaN;

  const get_video = () => skin.querySelector("video");
  const get_store = () => skin.closest("video-player")?.store;
  const is_fullscreen = () => container.matches(":fullscreen");
  const clear_idle = () => { if (idle_timer) { clearTimeout(idle_timer); idle_timer = 0; } };

  const hide_controls = (reason) => {
    clear_idle();
    if (!is_fullscreen()) return;
    if (reason === "auto" && (get_video()?.paused || has_active_overlay(shadow_root))) return;
    if (reason === "manual") container.focus({ preventScroll: true });
    hidden_reason = reason;
    hidden_at = Date.now();
    hide_x = last_x;
    hide_y = last_y;
    container.setAttribute("data-controls-collapsed", "");
    get_store()?.state?.toggleControls?.(false);
  };

  const schedule_idle = () => {
    clear_idle();
    if (!is_fullscreen() || hidden_reason || get_video()?.paused || has_active_overlay(shadow_root)) return;
    idle_timer = setTimeout(() => hide_controls("auto"), FULLSCREEN_IDLE_MS);
  };

  const show_controls = () => {
    hidden_reason = "";
    container.removeAttribute("data-controls-collapsed");
    get_store()?.state?.toggleControls?.(true);
    schedule_idle();
  };

  if (collapse_button) {
    collapse_button.addEventListener("pointerup", (event) => event.stopPropagation(), { signal });
    collapse_button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      hide_controls("manual");
    }, { signal });
  }

  // Capture phase filters synthetic 0px pointermove (from cursor:none / pointer-events:none hit-test changes)
  // before Video.js's bubble-phase controlsFeature listener can reset userActive.
  shadow_root.addEventListener("pointermove", (event) => {
    if (event.pointerType === "touch" || !is_fullscreen()) return;
    const { clientX: x, clientY: y } = event;
    if (event.buttons !== 0) { last_x = x; last_y = y; return; }
    if (hidden_reason === "manual") {
      if (Date.now() - hidden_at < MANUAL_HIDE_GRACE_MS) {
        hide_x = x; hide_y = y; last_x = x; last_y = y;
        event.stopImmediatePropagation();
        return;
      }
      if (!Number.isFinite(hide_x) || Math.hypot(x - hide_x, y - hide_y) < MANUAL_HIDE_WAKE_PX) {
        if (!Number.isFinite(hide_x)) { hide_x = x; hide_y = y; }
        event.stopImmediatePropagation();
        return;
      }
      last_x = x; last_y = y;
      show_controls();
      return;
    }
    const controls_hidden = hidden_reason === "auto" || get_store()?.state?.controlsVisible === false;
    if (controls_hidden) {
      if (!Number.isFinite(last_x) || Math.hypot(x - last_x, y - last_y) < POINTER_WAKE_PX) {
        if (!Number.isFinite(last_x)) { last_x = x; last_y = y; }
        event.stopImmediatePropagation();
        return;
      }
      last_x = x; last_y = y;
      show_controls();
      return;
    }
    if (x === last_x && y === last_y) {
      event.stopImmediatePropagation();
      return;
    }
    last_x = x; last_y = y;
    schedule_idle();
  }, { capture: true, signal });

  document.addEventListener("fullscreenchange", () => {
    clear_idle();
    hidden_reason = "";
    container.removeAttribute("data-controls-collapsed");
    if (is_fullscreen()) schedule_idle();
  }, { signal });

  document.addEventListener("keydown", (event) => {
    if (!is_fullscreen() || event.ctrlKey || event.metaKey || event.altKey || is_editable_event(event)) return;
    if (event.key.toLowerCase() !== HIDE_SHORTCUT_KEY) return;
    event.preventDefault();
    event.stopPropagation();
    const is_hidden = Boolean(hidden_reason) || get_store()?.state?.controlsVisible === false;
    if (is_hidden) show_controls();
    else hide_controls("manual");
  }, { signal });

  skin.addEventListener("play", () => { if (is_fullscreen() && !hidden_reason) schedule_idle(); }, { capture: true, signal });
  skin.addEventListener("pause", () => {
    clear_idle();
    if (hidden_reason === "auto") {
      hidden_reason = "";
      container.removeAttribute("data-controls-collapsed");
    }
  }, { capture: true, signal });
  skin.addEventListener("ended", () => {
    clear_idle();
    if (hidden_reason === "auto") {
      hidden_reason = "";
      container.removeAttribute("data-controls-collapsed");
    }
  }, { capture: true, signal });

  signal.addEventListener("abort", clear_idle, { once: true });
  return controller;
}

const VideoSkinCtor = customElements.get("video-skin");
if (VideoSkinCtor && !VideoSkinCtor.prototype.__codiscuss_fullscreen_wired) {
  const controllers = new WeakMap();
  const original_connected = VideoSkinCtor.prototype.connectedCallback;
  const original_disconnected = VideoSkinCtor.prototype.disconnectedCallback;
  VideoSkinCtor.prototype.connectedCallback = function connectedCallback(...args) {
    original_connected?.apply(this, args);
    controllers.get(this)?.abort();
    const controller = wire_fullscreen_controls(this);
    if (controller) controllers.set(this, controller);
  };
  VideoSkinCtor.prototype.disconnectedCallback = function disconnectedCallback(...args) {
    controllers.get(this)?.abort();
    controllers.delete(this);
    original_disconnected?.apply(this, args);
  };
  for (const skin of document.querySelectorAll("video-skin")) {
    if (!controllers.has(skin)) {
      const controller = wire_fullscreen_controls(skin);
      if (controller) controllers.set(skin, controller);
    }
  }
  VideoSkinCtor.prototype.__codiscuss_fullscreen_wired = true;
}
