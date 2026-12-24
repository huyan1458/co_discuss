/** DSH loads this plugin in its own process, without importing the runner. */
export const name = 'codiscuss-prompt';
export const inject = ['systemPrompt'];

export function apply(ctx, { text }) {
  ctx.systemPrompt.section({ name: 'codiscuss:prompt', order: 10000, text, interpolate: false });
  ctx.provide('codiscussPrompt', true);
}
