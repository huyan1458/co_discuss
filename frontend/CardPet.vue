<script>
// Where each mark's drawing ends inside its box (room #35941): the lowest point stands on the ground line and the contact
// shadow spans the drawing's width. Measured once per mark from the rendered SVG, in fractions of the box.
const FEET = new Map();
const MEASURE_BOX = 200, PIXEL_TOP = 0.2, PIXEL_HEIGHT = 0.58;

/** Measure a mark's foot (distance of its lowest point from the box bottom) and side margins. */
function measure_foot(key, markup, pixel) {
  if (FEET.has(key)) return FEET.get(key);
  const empty = { foot: 0, left: 0.1, right: 0.1 };
  if (typeof document === "undefined" || !markup) return empty;
  const box = document.createElement("div");
  box.style.cssText = `position:absolute;left:-${MEASURE_BOX * 3}px;top:0;width:${MEASURE_BOX}px;height:${MEASURE_BOX}px;visibility:hidden`;
  const top = pixel ? MEASURE_BOX * PIXEL_TOP : 0, height = pixel ? MEASURE_BOX * PIXEL_HEIGHT : MEASURE_BOX;
  box.innerHTML = `<div style="position:absolute;left:0;width:${MEASURE_BOX}px;top:${top}px;height:${height}px">${markup}</div>`;
  document.body.append(box);
  const svg = box.querySelector("svg");
  let left = Infinity, right = -Infinity, bottom = -Infinity;
  if (svg) {
    svg.style.cssText = "display:block;width:100%;height:100%";
    const origin = box.getBoundingClientRect();
    for (const shape of svg.querySelectorAll("path,rect,circle,ellipse,polygon,line,polyline")) {
      if (shape.closest("defs,clipPath,mask")) continue;
      const rect = shape.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      left = Math.min(left, rect.left - origin.left);
      right = Math.max(right, rect.right - origin.left);
      bottom = Math.max(bottom, rect.bottom - origin.top);
    }
  }
  box.remove();
  const measured = bottom < 0 ? empty : { foot: Math.max(0, (MEASURE_BOX - bottom) / MEASURE_BOX), left: Math.max(0, left / MEASURE_BOX), right: Math.max(0, (MEASURE_BOX - right) / MEASURE_BOX) };
  // A measurement before layout (zero-size box) is not kept, so the next pet measures again.
  if (bottom >= 0) FEET.set(key, measured);
  return measured;
}

// Quiet idle moves (room #35941): a roster moves one pet at a time every 3.5–7 s, a large card its own pet every 5–9 s;
// half of the moves are the eyes only.
const PACES = { roster: [3500, 7000], card: [5000, 9000] };
const EYE_MOVES = ["look", "glance", "blink2"];
// A platform's own moves (adapter profiles) in their small form; no full turns.
const BODY_MOVES = { walk: "shift", hop: "hop", peek: "lean", spin: "tilt", wiggle: "shake", squash: "settle", swim: "sway", doze: "doze", look: "glance" };
const MOVE_MS = { hop: 720, tilt: 1900, settle: 1700, stretch: 1600, lean: 2400, shake: 650, sway: 3000, shift: 2600, look: 2600, glance: 1800, blink2: 700, doze: 5200, cheer: 900 };
const roster_pets = new Set();
let roster_timer = 0;

/** One roster pet in view, not under the pointer, plays a move; the next tick is scheduled at random within the pace. */
function roster_tick() {
  const [low, high] = PACES.roster;
  roster_timer = setTimeout(roster_tick, low + Math.random() * (high - low));
  if (typeof document === "undefined" || document.hidden || document.documentElement?.hasAttribute?.("data-reader-scrolling")) return;
  const ready = [...roster_pets].filter((pet) => pet.idle_ready());
  ready[Math.floor(Math.random() * ready.length)]?.idle();
}
function join_roster(pet) {
  roster_pets.add(pet);
  if (!roster_timer) roster_timer = setTimeout(roster_tick, PACES.roster[0] * Math.random() + 800);
}
function leave_roster(pet) {
  roster_pets.delete(pet);
  if (!roster_pets.size) { clearTimeout(roster_timer); roster_timer = 0; }
}
</script>

<script setup>
/**
 * A platform's card pet (room #35683, #35941): the platform's own mark drawn in code, standing on a ground line with a
 * contact shadow, breathing, blinking and following the pointer with its eyes, with a small move now and then and a
 * crown that drops onto the host.
 *
 * Props: `platform` (platform ID; its pet comes from the adapter profiles, PLATFORM_PETS), `icon` (the plain icon
 * shown for a platform without a pet), `host` (wears the crown), `pace` (`card`: its own moves every 5–9 s; `roster`:
 * shares one 3.5–7 s turn with every other roster pet; `still`: no motion). Motion stops under prefers-reduced-motion or the page's own
 * motion switch.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { platform_pet } from "../runner/adapters/profiles.mjs";
import { PET_MARKS } from "./pet-marks.js";

const props = defineProps({ platform: { type: String, default: "" }, icon: { type: String, default: "" }, host: Boolean, pace: { type: String, default: "card" } });
const CROWN_OUT_MS = 550, CHEER_AFTER_CROWN_MS = 420;
const pet = computed(() => platform_pet(props.platform));
const mark = computed(() => pet.value && PET_MARKS[pet.value.mark]);
const pixel = computed(() => pet.value?.eye === "pixel");
const root = ref(null);
const move = ref(""), dropping = ref(false), leaving = ref(false), gaze = ref("");
const feet = ref({ foot: 0, left: 0.1, right: 0.1 });
let idle_timer = 0, move_timer = 0, crown_timer = 0;

const still = () => props.pace === "still" || typeof window === "undefined" || document.documentElement.dataset.motion === "off" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
// Each pet breathes and blinks on its own period, so a row of pets never moves in step.
const seed = computed(() => [...props.platform].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 9973, 7));
const pet_style = computed(() => {
  if (!pet.value) return undefined;
  const value = seed.value;
  return { "--a": pet.value.stage[0], "--b": pet.value.stage[1], "--foot": feet.value.foot.toFixed(4), "--sl": feet.value.left.toFixed(4), "--sr": feet.value.right.toFixed(4),
    "--bp": `${(3.6 + value % 17 / 10).toFixed(1)}s`, "--bd": `-${(value % 29 / 10).toFixed(1)}s`, "--kp": `${(4.4 + value % 31 / 10).toFixed(1)}s`, "--kd": `-${(value % 43 / 10).toFixed(1)}s`,
    "--dir": value % 2 ? 1 : -1 };
});
const eye_style = computed(() => {
  const [left, top, width, height, gap] = pet.value?.eyes || [0, 0, 0, 0, 0];
  const color = pet.value?.eye || "";
  return { "--l": `${left}%`, "--t": `${top}%`, "--w": `${width}%`, "--h": `${height}%`, "--g": `${gap}%`,
    ...color.startsWith("#") ? { "--ec": color } : {}, transform: gaze.value };
});
const eye_kind = computed(() => (pet.value?.eye || "").startsWith("#") ? "solid" : pet.value?.eye);

/** Play one move unless another is still running. */
function play(name) {
  if (move.value || still()) return;
  move.value = name;
  move_timer = setTimeout(() => { move.value = ""; }, MOVE_MS[name] || 900);
}

/** Half the time only the eyes move; otherwise one of the platform's own moves, in its small form. */
function idle() {
  if (Math.random() < 0.5) return play(EYE_MOVES[Math.floor(Math.random() * EYE_MOVES.length)]);
  const own = (pet.value?.actions || []).map((name) => BODY_MOVES[name]).filter(Boolean);
  const pool = own.length ? [...own, "hop", "settle"] : ["hop", "settle", "stretch"];
  play(pool[Math.floor(Math.random() * pool.length)]);
}

/** Whether this pet may take the roster's turn: on screen, not moving, not under the pointer. */
function idle_ready() {
  const element = root.value;
  if (!element?.isConnected || move.value || document.documentElement?.hasAttribute?.("data-reader-scrolling") || element.matches(":hover")) return false;
  const box = element.getBoundingClientRect();
  return box.width > 0 && box.bottom > 0 && box.top < window.innerHeight;
}
const handle = { idle, idle_ready };

/** A large card's pet keeps its own turn, paused while the pointer is on it or the tab is hidden. */
function schedule(delay) {
  idle_timer = setTimeout(() => {
    if (!document.hidden && idle_ready()) idle();
    const [low, high] = PACES.card;
    schedule(low + Math.random() * (high - low));
  }, delay);
}

/** Turn the eyes toward the pointer, a few percent of the mark at most. */
function follow(event) {
  if (still() || !root.value) return;
  const box = root.value.getBoundingClientRect();
  const x = Math.max(-1, Math.min(1, (event.clientX - box.left) / box.width * 2 - 1));
  const y = Math.max(-1, Math.min(1, (event.clientY - box.top) / box.height * 2 - 1));
  gaze.value = `translate(${(x * 3).toFixed(1)}%, ${(y * 2.2).toFixed(1)}%)`;
}

// The crown drops when this card becomes the host and flies off when another does; a card shown as host from the
// start wears it without a drop, so the first frame is still.
watch(() => props.host, (now) => {
  clearTimeout(crown_timer);
  if (still()) return;
  if (now) {
    leaving.value = false; dropping.value = true;
    crown_timer = setTimeout(() => { dropping.value = false; move.value = ""; play("cheer"); }, CHEER_AFTER_CROWN_MS);
  } else {
    dropping.value = false; leaving.value = true;
    crown_timer = setTimeout(() => { leaving.value = false; }, CROWN_OUT_MS);
  }
});
watch(mark, (markup) => { if (markup) feet.value = measure_foot(pet.value.mark, markup, pixel.value); }, { immediate: true });
onMounted(() => {
  if (mark.value) feet.value = measure_foot(pet.value.mark, mark.value, pixel.value);
  if (!pet.value || still()) return;
  if (props.pace === "roster") join_roster(handle);
  else schedule(PACES.card[0] * (0.4 + Math.random() * 0.6));
});
onBeforeUnmount(() => { leave_roster(handle); clearTimeout(idle_timer); clearTimeout(move_timer); clearTimeout(crown_timer); });
</script>

<template>
  <span ref="root" class="card-pet" :class="[move && `act-${move}`, { 'is-still': pace === 'still', 'is-happy': move === 'cheer', 'is-host': host, 'is-dropping': dropping, 'is-leaving': leaving, 'is-plain': !mark }]"
    :style="pet_style" aria-hidden="true" @pointermove="follow" @pointerleave="gaze = ''">
    <span class="card-pet-body-box">
      <span v-if="mark" class="card-pet-shadow" />
      <span class="card-pet-body">
        <span class="card-pet-breath">
          <template v-if="mark">
            <span class="card-pet-mark" :class="{ 'is-pixel': pixel }" v-html="mark" />
            <span class="card-pet-eyes" :class="[`is-${eye_kind}`, { 'is-pixel-box': pixel }]" :style="eye_style"><i class="card-pet-eye" /><i class="card-pet-eye" /></span>
          </template>
          <img v-else-if="icon" class="card-pet-icon" :src="icon" alt="" />
        </span>
        <span v-if="host || leaving" class="card-pet-crown" :style="{ '--ct': `${pet?.crown ?? -6}%` }">
          <svg viewBox="0 -2.6 6 2.6" shape-rendering="crispEdges"><g fill="#f2b33d"><rect x="0" y="-1" width="6" height="1" /><rect x="0" y="-2" width="1" height="1" /><rect x="2.5" y="-2.6" width="1" height="1.6" /><rect x="5" y="-2" width="1" height="1" /></g><rect x="2.5" y="-1" width="1" height=".5" fill="#e5484d" /></svg>
        </span>
        <span class="card-pet-zzz">z</span>
      </span>
    </span>
  </span>
</template>

<style scoped>
/* A floor and a horizon at 60% of the art; the pet's lowest point stands at 65%, its shadow under it (room #35941). */
.card-pet { position: absolute; inset: 0; display: block; overflow: hidden; container-type: size; --a: #8b8f98; --b: #16171b; --foot: 0; --sl: .1; --sr: .1; --dir: 1;
  background: linear-gradient(to bottom, transparent 0 59.5%, color-mix(in srgb, var(--a) 34%, var(--b)) 59.5% 60%, color-mix(in srgb, var(--a) 15%, var(--b)) 60%, var(--b) 100%),
    radial-gradient(circle at 50% 36%, color-mix(in srgb, var(--a) 36%, var(--b)) 0, var(--b) 74%); }
.card-pet.is-plain { background: radial-gradient(circle at 50% 40%, color-mix(in srgb, var(--a) 36%, var(--b)) 0, var(--b) 74%); }
.card-pet-body-box { position: absolute; left: 27cqw; width: 46cqw; height: 46cqw; bottom: calc(35cqh - var(--foot) * 46cqw); }
.card-pet.is-plain .card-pet-body-box { bottom: auto; top: 20cqh; }
.card-pet-shadow { position: absolute; left: calc(var(--sl) * 100% - 7%); right: calc(var(--sr) * 100% - 7%); bottom: calc(var(--foot) * 100% - 5.5%); height: 11%; border-radius: 50%;
  background: radial-gradient(ellipse at center, rgba(0, 0, 0, .62) 0, rgba(0, 0, 0, .3) 45%, transparent 72%); }
.card-pet-body, .card-pet-breath { position: absolute; inset: 0; display: block; transform-origin: 50% calc((1 - var(--foot)) * 100%); }
.card-pet-breath { animation: pet-breath var(--bp, 4s) var(--bd, 0s) ease-in-out infinite; }
.card-pet-mark { position: absolute; inset: 0; }
.card-pet-mark :deep(svg) { display: block; width: 100%; height: 100%; overflow: visible; }
.card-pet-mark.is-pixel { top: 20%; height: 58%; }
.card-pet-icon { position: absolute; inset: 12%; width: 76%; height: 76%; object-fit: contain; }
.card-pet-eyes { position: absolute; inset: 0; pointer-events: none; transition: transform .25s ease-out; }
.card-pet-eyes.is-pixel-box { top: 20%; height: 58%; }
.card-pet-eyes i { position: absolute; top: var(--t); left: var(--l); width: var(--w); height: var(--h); transform-origin: 50% 50%; animation: pet-blink var(--kp, 5s) var(--kd, 0s) infinite; }
.card-pet-eyes i + i { left: calc(var(--l) + var(--g)); }
.card-pet-eyes.is-pixel i { background: #2a1810; }
.card-pet-eyes.is-solid i { background: var(--ec); border-radius: 28%; }
/* A mark with eyes of its own blinks them; the whale's eye is closed by a lid of its body colour. */
.card-pet-eyes.is-own, .card-pet-eyes.is-lid i + i { display: none; }
.card-pet-eyes.is-lid i { background: var(--a); border-radius: 0; transform-origin: 50% 0; transform: scaleY(0); animation: pet-lid var(--kp, 5s) var(--kd, 0s) infinite; }
.card-pet-mark :deep(.pet-own-eye rect) { transform-box: fill-box; transform-origin: 50% 50%; animation: pet-blink var(--kp, 5s) var(--kd, 0s) infinite; }
.card-pet.is-happy .card-pet-eyes i { animation: none; transform: scaleY(.22) translateY(10%); }
.card-pet.is-happy .card-pet-mark :deep(.pet-own-eye rect) { animation: none; transform: scaleY(.25); }
.card-pet.is-happy .card-pet-eyes.is-lid i { animation: none; transform: scaleY(.7); }
.card-pet-zzz { position: absolute; right: -4%; top: 0; color: #fff; font: 700 13px/1 system-ui; opacity: 0; }
.card-pet-crown { position: absolute; left: 30%; top: var(--ct); width: 40%; pointer-events: none; }
.card-pet-crown svg { display: block; width: 100%; }
.card-pet.is-dropping .card-pet-crown { animation: pet-crown-in .7s cubic-bezier(.3, 1.5, .5, 1) both; }
.card-pet.is-leaving .card-pet-crown { animation: pet-crown-out .5s ease-in forwards; }
/* Body moves: small (a 7% hop, a 4° tilt), the shadow shrinking while the pet is in the air. */
.card-pet.act-hop .card-pet-body, .card-pet.act-cheer .card-pet-body { animation: pet-hop .72s cubic-bezier(.4, 0, .5, 1); }
.card-pet.act-hop .card-pet-shadow, .card-pet.act-cheer .card-pet-shadow { animation: pet-shadow-hop .72s cubic-bezier(.4, 0, .5, 1); }
.card-pet.act-cheer .card-pet-body, .card-pet.act-cheer .card-pet-shadow { animation-duration: .45s; animation-iteration-count: 2; }
.card-pet.act-tilt .card-pet-body { animation: pet-tilt 1.9s ease-in-out; }
.card-pet.act-settle .card-pet-body { animation: pet-settle 1.7s ease-in-out; }
.card-pet.act-stretch .card-pet-body { animation: pet-stretch 1.6s ease-in-out; }
.card-pet.act-lean .card-pet-body { animation: pet-lean 2.4s ease-in-out; }
.card-pet.act-lean .card-pet-eyes, .card-pet.act-shift .card-pet-eyes { animation: pet-eyes-side 2.4s ease-in-out; }
.card-pet.act-shake .card-pet-body { animation: pet-shake .65s ease-in-out; }
.card-pet.act-sway .card-pet-body { animation: pet-sway 3s ease-in-out; }
.card-pet.act-shift .card-pet-body-box { animation: pet-shift 2.6s ease-in-out; }
.card-pet.act-shift .card-pet-body { animation: pet-shift-bob 2.6s linear; }
.card-pet.act-shift .card-pet-mark :deep(.pet-legs-a) { animation: pet-step .23s steps(1) 4, pet-step .23s steps(1) 4 1.56s; }
.card-pet.act-shift .card-pet-mark :deep(.pet-legs-b) { animation: pet-step .23s steps(1) 4 reverse, pet-step .23s steps(1) 4 1.56s reverse; }
/* Eye moves. */
.card-pet.act-look .card-pet-eyes { animation: pet-look 2.6s ease-in-out; }
.card-pet.act-glance .card-pet-eyes { animation: pet-glance 1.8s ease-in-out; }
.card-pet.act-blink2 .card-pet-eyes:not(.is-lid) i, .card-pet.act-blink2 .card-pet-mark :deep(.pet-own-eye rect) { animation: pet-blink2 .7s; }
.card-pet.act-blink2 .card-pet-eyes.is-lid i { animation: pet-lid2 .7s; }
.card-pet.act-doze .card-pet-eyes:not(.is-lid) i, .card-pet.act-doze .card-pet-mark :deep(.pet-own-eye rect) { animation: pet-doze-eye 5.2s ease-in-out; }
.card-pet.act-doze .card-pet-eyes.is-lid i { animation: pet-doze-lid 5.2s ease-in-out; }
.card-pet.act-doze .card-pet-body { animation: pet-doze-body 5.2s ease-in-out; }
.card-pet.act-doze .card-pet-zzz { animation: pet-zzz 2.2s ease-out .9s 2; }
@keyframes pet-breath { 0%, 100% { transform: none; } 50% { transform: scale(.992, 1.022); } }
@keyframes pet-blink { 0%, 96%, 100% { transform: scaleY(1); } 98% { transform: scaleY(.1); } }
@keyframes pet-lid { 0%, 95%, 100% { transform: scaleY(0); } 97.5% { transform: scaleY(1); } }
@keyframes pet-blink2 { 0%, 40%, 60%, 100% { transform: scaleY(1); } 20%, 80% { transform: scaleY(.1); } }
@keyframes pet-lid2 { 0%, 40%, 60%, 100% { transform: scaleY(0); } 20%, 80% { transform: scaleY(1); } }
@keyframes pet-hop { 0% { transform: none; } 20% { transform: scale(1.05, .93); } 48% { transform: translateY(-7%) scale(.98, 1.03); } 74% { transform: translateY(0) scale(1.04, .95); } 100% { transform: none; } }
@keyframes pet-shadow-hop { 0%, 20%, 74%, 100% { transform: none; opacity: 1; } 48% { transform: scale(.8); opacity: .55; } }
@keyframes pet-tilt { 0%, 100% { transform: none; } 24%, 62% { transform: rotate(calc(var(--dir) * 4deg)); } }
@keyframes pet-settle { 0%, 100% { transform: none; } 36% { transform: scale(1.035, .955); } 72% { transform: scale(.992, 1.012); } }
@keyframes pet-stretch { 0%, 100% { transform: none; } 30%, 56% { transform: scale(.975, 1.05); } 80% { transform: scale(1.012, .986); } }
@keyframes pet-lean { 0%, 100% { transform: none; } 26%, 60% { transform: translateX(calc(var(--dir) * 3%)) rotate(calc(var(--dir) * 3deg)); } }
@keyframes pet-shake { 0%, 100% { transform: none; } 15% { transform: rotate(-2.5deg); } 35% { transform: rotate(2.5deg); } 55% { transform: rotate(-1.8deg); } 75% { transform: rotate(1.2deg); } }
@keyframes pet-sway { 0%, 100% { transform: none; } 25% { transform: translateX(-2%) rotate(-2.5deg); } 70% { transform: translateX(2%) rotate(2.5deg); } }
@keyframes pet-shift { 0%, 100% { transform: none; } 35%, 60% { transform: translateX(calc(var(--dir) * 7%)); } }
@keyframes pet-shift-bob { 0%, 18%, 35%, 60%, 80%, 100% { transform: none; } 9%, 27%, 70%, 90% { transform: translateY(-2%); } }
@keyframes pet-step { 50% { transform: translateY(-12%); } }
@keyframes pet-look { 0%, 100% { transform: none; } 15%, 40% { transform: translateX(-5%); } 55%, 80% { transform: translateX(5%); } }
@keyframes pet-glance { 0%, 100% { transform: none; } 25%, 65% { transform: translate(calc(var(--dir) * 3%), -4%); } }
@keyframes pet-eyes-side { 0%, 100% { transform: none; } 22%, 60% { transform: translateX(calc(var(--dir) * 4%)); } }
@keyframes pet-doze-eye { 0%, 100% { transform: scaleY(1); } 10%, 90% { transform: scaleY(.12); } }
@keyframes pet-doze-lid { 0%, 100% { transform: scaleY(0); } 10%, 90% { transform: scaleY(.85); } }
@keyframes pet-doze-body { 0%, 100% { transform: none; } 14%, 86% { transform: scale(1.02, .965); } }
@keyframes pet-zzz { 0% { opacity: 0; transform: none; } 30% { opacity: .85; } 100% { opacity: 0; transform: translate(40%, -120%) scale(1.3); } }
@keyframes pet-crown-in { 0% { opacity: 0; transform: translateY(-260%) rotate(-25deg); } 60% { opacity: 1; transform: translateY(10%) rotate(6deg); } 80% { transform: translateY(-12%) rotate(-3deg); } 100% { opacity: 1; transform: none; } }
@keyframes pet-crown-out { 0% { opacity: 1; transform: none; } 100% { opacity: 0; transform: translate(60%, -300%) rotate(40deg); } }
.card-pet.is-still :deep(*) { animation: none !important; transition: none !important; }
@media (prefers-reduced-motion: reduce) {
  .card-pet *, .card-pet :deep(*) { animation: none !important; transition: none !important; }
}
:global(html[data-motion="off"]) .card-pet *, :global(html[data-motion="off"]) .card-pet :deep(*) { animation: none !important; transition: none !important; }
</style>
