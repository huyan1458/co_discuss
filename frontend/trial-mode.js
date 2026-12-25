/**
 * Shared trial / demo-mode helpers for the temporary lending workbench.
 * Keeps all trial-mode checks consistent without altering normal rooms.
 */
export function is_url_trial() {
  if (typeof window === "undefined") return false;
  try {
    return new URLSearchParams(window.location.search).get("trial") === "1";
  } catch {
    return false;
  }
}

export function is_trial_mode(view) {
  const state = view?.value ?? view;
  if (!state) return is_url_trial();
  return Boolean(
    state.trial?.enabled
    || state.demo_mode
    || state.room?.demo_mode
    || state.launch?.trial?.enabled
    || is_url_trial()
  );
}

export function trial_lease_id(view) {
  const state = view?.value ?? view;
  return String(
    state?.trial?.lease_id
    || state?.trial?.id
    || state?.room?.lease_id
    || state?.launch?.trial?.lease_id
    || "default"
  );
}

export function trial_project_path(view) {
  const state = view?.value ?? view;
  return String(
    state?.trial?.project_path
    || state?.demo_project
    || state?.launch?.trial?.project_path
    || "demo/coupon-ledger"
  );
}

export function tour_storage_key(view) {
  return `codiscuss.trial-tour.${trial_lease_id(view)}`;
}

export function read_tour_status(view) {
  if (typeof localStorage === "undefined") return "";
  try {
    return localStorage.getItem(tour_storage_key(view)) || "";
  } catch {
    return "";
  }
}

export function write_tour_status(view, status) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(tour_storage_key(view), status);
  } catch {
    /* storage blocked */
  }
}
