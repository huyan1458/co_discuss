/** Call the same translator as delivery with test-specific home, platform or project roots. */
import { delivery_policy } from '../runner/adapters/common.mjs';
import { adapter_of } from '../runner/adapters/index.mjs';

/** Get the native flags without starting a Claude session. */
export function claude_args(config, task, user_home) {
  return adapter_of('claude').permissions(config, { ...task, user_home }, delivery_policy(config, task)).args;
}

/** Build a Codex profile for a specific operating system. */
export function codex_profile(config, task, platform) {
  return adapter_of('codex_cli').permissions(config, { ...task, platform }, delivery_policy(config, task));
}

/** Inspect Pi's native restrictions independently of relay tool selection. */
export function pi_native(config, task, project_root, user_home) {
  return adapter_of('api').permissions(config, { ...task, project_root, user_home }, delivery_policy(config, task)).native;
}
