const TAU = 2 * Math.PI;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const PRESETS = {
  64: { count: 96, dot: 1.05, radius: 25 },
  20: { count: 36, dot: 0.62, radius: 7.4 },
};
const STATES = ["working", "searching", "connecting"];
const BANDS = 4;
const SPHERE_TILT = -0.25;
// Per-point slots in a projection buffer: x, y, radius, alpha.
const STRIDE = 4;

// The working rings never change their orientation, so each band's rotation terms are computed once.
const BAND_ROTATIONS = Array.from({ length: BANDS }, (_, band) => {
  const yaw = band * 0.85;
  const tilt = 0.48 + band * 0.64;
  return { cos_yaw: Math.cos(yaw), sin_yaw: Math.sin(yaw), cos_tilt: Math.cos(tilt), sin_tilt: Math.sin(tilt) };
});
const SPHERE_COS_TILT = Math.cos(SPHERE_TILT);
const SPHERE_SIN_TILT = Math.sin(SPHERE_TILT);
const sphere_cache = new Map();

/** Unrotated golden-spiral points for a sphere of `count` dots, laid out as x, y, z triples. */
function sphere_points(count) {
  let points = sphere_cache.get(count);
  if (points) return points;
  points = new Float64Array(count * 3);
  for (let index = 0; index < count; index++) {
    const y = (index + 0.5) * 2 / count - 1;
    const angle = index * GOLDEN_ANGLE;
    const radius = Math.sqrt(1 - y * y);
    points[index * 3] = radius * Math.cos(angle);
    points[index * 3 + 1] = y;
    points[index * 3 + 2] = radius * Math.sin(angle);
  }
  sphere_cache.set(count, points);
  return points;
}

/** Writes one projected point; the rotation matches the original yaw-then-tilt formula term for term. */
function write_point(out, index, x, y, z, rotation, state, preset, time) {
  const side = x * rotation.cos_yaw + z * rotation.sin_yaw;
  const depth = z * rotation.cos_yaw - x * rotation.sin_yaw;
  const turned_y = y * rotation.cos_tilt - depth * rotation.sin_tilt;
  const turned_z = y * rotation.sin_tilt + depth * rotation.cos_tilt;
  const scale = 1 / (1 - turned_z * 0.19);
  const beam = state === "searching"
    ? 0.28 + 0.72 * Math.max(0, Math.cos(Math.atan2(turned_z, side) - time * 2.2)) ** 9
    : 1;
  const slot = index * STRIDE;
  out[slot] = side * preset.radius * scale;
  out[slot + 1] = turned_y * preset.radius * scale;
  out[slot + 2] = preset.dot * scale * (state === "connecting" ? 1.25 : 1);
  out[slot + 3] = (0.32 + (turned_z + 1) * 0.31) * beam;
}

/** Fills the orb's reused buffer with this frame's points and returns how many were written. */
function project(orb, state, preset, time) {
  const count = state === "connecting" ? preset.count / 4 : preset.count;
  if (!orb.points || orb.points.length < count * STRIDE) orb.points = new Float64Array(count * STRIDE);
  const out = orb.points;
  if (state === "working") {
    for (let index = 0; index < count; index++) {
      const band = index % BANDS;
      const angle = TAU * Math.floor(index / 4) / (count / 4) + time * (0.7 + band * 0.2);
      write_point(out, index, Math.cos(angle), 0, Math.sin(angle), BAND_ROTATIONS[band], state, preset, time);
    }
    return count;
  }
  // The sphere turns as a whole, so the view angle's terms are shared by every point of the frame.
  const yaw = 0.4 + time * 0.45;
  const rotation = orb.sphere_rotation;
  rotation.cos_yaw = Math.cos(yaw);
  rotation.sin_yaw = Math.sin(yaw);
  const base = sphere_points(count);
  for (let index = 0; index < count; index++) {
    const offset = index * 3;
    write_point(out, index, base[offset], base[offset + 1], base[offset + 2], rotation, state, preset, time);
  }
  return count;
}

function draw_links(ctx, points, count, size, time) {
  const reach = size * 0.34;
  ctx.lineWidth = size === 20 ? 0.48 : 0.7;
  for (let index = 0; index < count; index++) {
    const x = points[index * STRIDE];
    const y = points[index * STRIDE + 1];
    for (let next = index + 1; next < count; next++) {
      const other_x = points[next * STRIDE];
      const other_y = points[next * STRIDE + 1];
      const delta_x = x - other_x;
      const delta_y = y - other_y;
      // Math.hypot allocates per call in V8; the plain root differs by at most a few ulps and never changes a link or an 8-bit alpha.
      const distance = Math.sqrt(delta_x * delta_x + delta_y * delta_y);
      if (distance >= reach) continue;
      const pulse = 0.18 + 0.82 * (0.5 + 0.5 * Math.cos(index + next + time * 3)) ** 2;
      ctx.globalAlpha = (1 - distance / reach) * pulse;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(other_x, other_y);
      ctx.stroke();
    }
  }
}

function paint(orb, root) {
  const { canvas, ctx, size, state } = orb;
  const time = root.dataset.motion === "off" ? 0 : orb.time;
  const ratio = canvas.width / size;
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, size, size);
  ctx.translate(size / 2, size / 2);
  const theme = root.dataset.theme;
  ctx.fillStyle = ctx.strokeStyle = theme === "channel-light" || theme === "light" ? "#25313d" : "#edf3fa";
  const count = project(orb, state, PRESETS[size], time);
  const points = orb.points;
  if (state === "connecting") draw_links(ctx, points, count, size, time);
  for (let index = 0; index < count; index++) {
    const slot = index * STRIDE;
    ctx.globalAlpha = points[slot + 3];
    ctx.beginPath();
    ctx.arc(points[slot], points[slot + 1], points[slot + 2], 0, TAU);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function configure(orb, { state, size }, root) {
  const next_state = STATES.includes(state) ? state : "working";
  if (next_state !== orb.state) orb.time = 0;
  orb.state = next_state;
  orb.size = size === 20 ? 20 : 64;
  const pixels = Math.round(orb.size * Math.min(window.devicePixelRatio || 1, 2));
  if (orb.canvas.width !== pixels || orb.canvas.height !== pixels) {
    orb.canvas.width = orb.canvas.height = pixels;
  }
  paint(orb, root);
}

/** Mount a canvas indicator with an options update method and an unmount cleanup method. */
export function mount_loading_orb(canvas, options = {}) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return { update() {}, destroy() {} };
  const root = document.documentElement;
  const orb = {
    canvas, ctx, time: 0, points: null,
    sphere_rotation: { cos_yaw: 1, sin_yaw: 0, cos_tilt: SPHERE_COS_TILT, sin_tilt: SPHERE_SIN_TILT },
  };
  let visible = !window.IntersectionObserver;
  let frame = 0;
  let previous;

  function sync() {
    if (visible && !document.hidden && root.dataset.motion !== "off") {
      if (!frame) frame = requestAnimationFrame(tick);
    } else {
      cancelAnimationFrame(frame);
      frame = 0;
      previous = undefined;
    }
  }

  function tick(now) {
    frame = 0;
    orb.time += previous === undefined ? 0 : Math.min(now - previous, 50) / 1000;
    previous = now;
    paint(orb, root);
    sync();
  }

  const visibility = window.IntersectionObserver && new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  });
  const settings = new MutationObserver(() => { paint(orb, root); sync(); });
  settings.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-motion"] });
  visibility?.observe(canvas);
  document.addEventListener("visibilitychange", sync);
  configure(orb, options, root);
  sync();
  return {
    update(next) { configure(orb, next, root); },
    destroy() {
      cancelAnimationFrame(frame);
      visibility?.disconnect();
      settings.disconnect();
      document.removeEventListener("visibilitychange", sync);
    },
  };
}
