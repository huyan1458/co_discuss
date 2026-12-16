<script setup>
/**
 * A platform's card pet (room #35683): the platform's own mark drawn in code, with eyes that blink and follow the
 * pointer, a small idle move every few seconds, and a crown that drops onto the host.
 *
 * Props: `platform` (platform ID; its pet comes from the adapter profiles, PLATFORM_PETS), `icon` (the plain icon
 * shown for a platform without a pet), `host` (wears the crown). Motion stops under prefers-reduced-motion or the
 * page's own motion switch.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { platform_pet } from "../runner/adapters/profiles.mjs";
import { PET_MARKS } from "./pet-marks.js";

const props = defineProps({ platform: { type: String, default: "" }, icon: { type: String, default: "" }, host: Boolean });
// How long each move's animation runs (ms), matching the keyframes below.
const MOVE_MS = { hop: 600, wiggle: 750, squash: 650, spin: 950, peek: 1650, swim: 2050, walk: 2450, look: 1850, cheer: 950, doze: 2500 };
const IDLE_MIN_MS = 2600, IDLE_SPREAD_MS = 4200, FIRST_SPREAD_MS = 2400;
const CROWN_OUT_MS = 550, CHEER_AFTER_CROWN_MS = 420;
const pet = computed(() => platform_pet(props.platform));
const mark = computed(() => pet.value && PET_MARKS[pet.value.mark]);
const root = ref(null);
const move = ref(""), dropping = ref(false), leaving = ref(false), gaze = ref("");
let idle_timer = 0, move_timer = 0, crown_timer = 0;

const still = () => typeof window === "undefined" || document.documentElement.dataset.motion === "off" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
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

/** Every few seconds, pick one of the pet's own moves; paused while the pointer is on the card or the tab is hidden. */
function schedule(delay) {
  idle_timer = setTimeout(() => {
    if (!document.hidden && !root.value?.matches(":hover")) {
      const pool = [...pet.value.actions, "hop", "look"];
      play(pool[Math.floor(Math.random() * pool.length)]);
    }
    schedule(IDLE_MIN_MS + Math.random() * IDLE_SPREAD_MS);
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
onMounted(() => { if (pet.value && !still()) schedule(Math.random() * FIRST_SPREAD_MS + IDLE_MIN_MS / 2); });
onBeforeUnmount(() => { clearTimeout(idle_timer); clearTimeout(move_timer); clearTimeout(crown_timer); });
</script>

<template>
  <span ref="root" class="card-pet" :class="[move === 'doze' ? 'is-doze' : move && `act-${move}`, { 'is-happy': move === 'cheer', 'is-host': host, 'is-dropping': dropping, 'is-leaving': leaving, 'is-plain': !mark }]"
    :style="pet ? { '--a': pet.stage[0], '--b': pet.stage[1] } : undefined" aria-hidden="true" @pointermove="follow" @pointerleave="gaze = ''">
    <span class="card-pet-shadow" />
    <span class="card-pet-body-box">
      <span class="card-pet-body">
        <template v-if="mark">
          <span class="card-pet-mark" :class="{ 'is-pixel': pet.eye === 'pixel' }" v-html="mark" />
          <span class="card-pet-eyes" :class="[`is-${eye_kind}`, { 'is-pixel-box': pet.eye === 'pixel' }]" :style="eye_style"><i /><i /></span>
        </template>
        <img v-else-if="icon" class="card-pet-icon" :src="icon" alt="" />
        <span v-if="host || leaving" class="card-pet-crown" :style="{ '--ct': `${pet?.crown ?? -6}%` }">
          <svg viewBox="0 -2.6 6 2.6" shape-rendering="crispEdges"><g fill="#f2b33d"><rect x="0" y="-1" width="6" height="1" /><rect x="0" y="-2" width="1" height="1" /><rect x="2.5" y="-2.6" width="1" height="1.6" /><rect x="5" y="-2" width="1" height="1" /></g><rect x="2.5" y="-1" width="1" height=".5" fill="#e5484d" /></svg>
        </span>
        <span class="card-pet-zzz">z</span>
      </span>
    </span>
  </span>
</template>

<style scoped>
.card-pet { position: absolute; inset: 0; display: block; overflow: hidden; --a: #8b8f98; --b: #16171b;
  background: radial-gradient(circle at 50% 40%, color-mix(in srgb, var(--a) 36%, var(--b)) 0, var(--b) 74%); }
.card-pet-shadow { position: absolute; left: 33%; right: 33%; top: 66%; height: 5%; border-radius: 50%; background: rgba(0, 0, 0, .4); filter: blur(4px); }
.card-pet-body-box { position: absolute; left: 27%; width: 46%; top: 20%; aspect-ratio: 1; }
.card-pet-body { position: relative; display: block; width: 100%; height: 100%; transform-origin: 50% 100%; }
.card-pet-mark { position: absolute; inset: 0; }
.card-pet-mark :deep(svg) { display: block; width: 100%; height: 100%; overflow: visible; }
.card-pet-mark.is-pixel { top: 20%; height: 58%; }
.card-pet-icon { position: absolute; inset: 12%; width: 76%; height: 76%; object-fit: contain; }
.card-pet-eyes { position: absolute; inset: 0; pointer-events: none; transition: transform .12s; }
.card-pet-eyes.is-pixel-box { top: 20%; height: 58%; }
.card-pet-eyes i { position: absolute; top: var(--t); left: var(--l); width: var(--w); height: var(--h); transform-origin: 50% 50%; animation: pet-blink 4.8s infinite; }
.card-pet-eyes i + i { left: calc(var(--l) + var(--g)); }
.card-pet-eyes.is-pixel i { background: #2a1810; }
.card-pet-eyes.is-solid i { background: var(--ec); border-radius: 28%; }
/* A mark with eyes of its own blinks them; the whale's eye is closed by a lid of its body colour. */
.card-pet-eyes.is-own, .card-pet-eyes.is-lid i + i { display: none; }
.card-pet-eyes.is-lid i { background: var(--a); border-radius: 0; transform-origin: 50% 0; transform: scaleY(0); animation: pet-lid 5.2s infinite; }
.card-pet-mark :deep(.pet-own-eye rect) { transform-box: fill-box; transform-origin: 50% 50%; animation: pet-blink 4.8s infinite; }
.card-pet.is-happy .card-pet-eyes i { animation: none; transform: scaleY(.22) translateY(10%); }
.card-pet.is-doze .card-pet-eyes i { animation: none; transform: scaleY(.12); }
.card-pet.is-happy .card-pet-mark :deep(.pet-own-eye rect), .card-pet.is-doze .card-pet-mark :deep(.pet-own-eye rect) { animation: none; transform: scaleY(.25); }
.card-pet.is-happy .card-pet-eyes.is-lid i, .card-pet.is-doze .card-pet-eyes.is-lid i { animation: none; transform: scaleY(.7); }
.card-pet-zzz { position: absolute; right: -6%; top: -14%; color: #fff; font: 700 15px/1 system-ui; opacity: 0; }
.card-pet.is-doze .card-pet-zzz { animation: pet-zzz 2.4s ease-out; }
.card-pet-crown { position: absolute; left: 30%; top: var(--ct); width: 40%; pointer-events: none; }
.card-pet-crown svg { display: block; width: 100%; }
.card-pet.is-dropping .card-pet-crown { animation: pet-crown-in .7s cubic-bezier(.3, 1.5, .5, 1) both; }
.card-pet.is-leaving .card-pet-crown { animation: pet-crown-out .5s ease-in forwards; }
.card-pet.act-hop .card-pet-body, .card-pet.act-cheer .card-pet-body { animation: pet-hop .55s cubic-bezier(.3, .7, .4, 1); }
.card-pet.act-cheer .card-pet-body { animation-iteration-count: 2; animation-duration: .45s; }
.card-pet.act-wiggle .card-pet-body { animation: pet-wiggle .7s ease-in-out; }
.card-pet.act-squash .card-pet-body { animation: pet-squash .6s ease; }
.card-pet.act-spin .card-pet-body { animation: pet-spin .9s cubic-bezier(.5, 0, .3, 1); }
.card-pet.act-peek .card-pet-body { animation: pet-peek 1.6s ease-in-out; }
.card-pet.act-swim .card-pet-body { animation: pet-swim 2s ease-in-out; }
.card-pet.act-walk .card-pet-body-box { animation: pet-walk 2.4s ease-in-out; }
.card-pet.act-walk .card-pet-mark :deep(.pet-legs-a) { animation: pet-step .22s steps(1) 10; }
.card-pet.act-walk .card-pet-mark :deep(.pet-legs-b) { animation: pet-step .22s steps(1) 10 reverse; }
.card-pet.act-walk .card-pet-mark :deep(.pet-claw-r) { animation: pet-wave .18s steps(1) 6 .9s; }
.card-pet.act-look .card-pet-eyes { animation: pet-look 1.8s ease-in-out; }
@keyframes pet-blink { 0%, 95%, 100% { transform: scaleY(1); } 97.5% { transform: scaleY(.1); } }
@keyframes pet-lid { 0%, 93%, 100% { transform: scaleY(0); } 96% { transform: scaleY(1); } }
@keyframes pet-hop { 0% { transform: scale(1.06, .92); } 35% { transform: translateY(-22%) scale(.96, 1.05); } 70% { transform: translateY(0) scale(1.05, .94); } 100% { transform: none; } }
@keyframes pet-wiggle { 20% { transform: rotate(-10deg); } 45% { transform: rotate(9deg); } 70% { transform: rotate(-5deg); } 100% { transform: none; } }
@keyframes pet-squash { 30% { transform: scale(1.14, .84); } 60% { transform: scale(.92, 1.1); } 100% { transform: none; } }
@keyframes pet-spin { 0% { transform: perspective(300px) rotateY(0); } 100% { transform: perspective(300px) rotateY(360deg); } }
@keyframes pet-peek { 25% { transform: translateX(-12%) rotate(-8deg); } 55% { transform: translateX(12%) rotate(8deg); } 100% { transform: none; } }
@keyframes pet-swim { 25% { transform: translate(-10%, -6%) rotate(-6deg); } 50% { transform: translate(0, -10%); } 75% { transform: translate(10%, -4%) rotate(6deg); } 100% { transform: none; } }
@keyframes pet-walk { 30% { transform: translateX(-22%); } 70% { transform: translateX(22%); } 100% { transform: none; } }
@keyframes pet-step { 50% { transform: translateY(-12%); } }
@keyframes pet-wave { 50% { transform: translateY(-50%); } }
@keyframes pet-look { 20% { transform: translateX(-4%); } 45% { transform: translateX(4%); } 65% { transform: translate(2%, -3%); } 100% { transform: none; } }
@keyframes pet-zzz { 0% { opacity: 0; transform: none; } 30% { opacity: .9; } 100% { opacity: 0; transform: translate(40%, -120%) scale(1.4); } }
@keyframes pet-crown-in { 0% { opacity: 0; transform: translateY(-260%) rotate(-25deg); } 60% { opacity: 1; transform: translateY(10%) rotate(6deg); } 80% { transform: translateY(-12%) rotate(-3deg); } 100% { opacity: 1; transform: none; } }
@keyframes pet-crown-out { 0% { opacity: 1; transform: none; } 100% { opacity: 0; transform: translate(60%, -300%) rotate(40deg); } }
@media (prefers-reduced-motion: reduce) {
  .card-pet *, .card-pet :deep(*) { animation: none !important; transition: none !important; }
}
</style>
