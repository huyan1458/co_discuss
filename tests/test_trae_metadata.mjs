import assert from 'node:assert/strict';
import test from 'node:test';

import { normalize_trae_turn, read_trae_selection } from '../runner/adapters/trae_metadata.mjs';

test('reads only the bound thread selection and distinguishes Auto from a manual choice', async () => {
  const selections = await read_trae_selection(async (command, args) => {
    assert.equal(command, 'icube.chat.localThread.readSelection');
    assert.equal(args.threadId, 'room-thread');
    assert.ok(args.connectionId);
    assert.ok(args.deadline > Date.now());
    return { code: 0, data: { threadId: args.threadId, connectionId: args.connectionId, models: {
      builtin: { mode: 'manual', model: { modelName: 'test-model', configName: 'test-config' },
        thinking: 'high', maxMode: false },
      automatic: { mode: 'auto', model: { modelName: 'fallback-model' } },
      disabled: { mode: 'unavailable' },
    } } };
  }, 'room-thread');

  assert.deepEqual(selections, {
    builtin: { mode: 'manual', model: 'test-model', config_name: 'test-config', effort: 'high', max_mode: false },
    automatic: { mode: 'auto' },
  });
});

test('ignores unavailable or mismatched replies and skips calls without a room thread', async () => {
  let calls = 0;
  const execute = async (_command, args) => {
    calls += 1;
    return { code: 0, data: { threadId: args.threadId, connectionId: 'wrong-connection',
      models: { builtin: { mode: 'auto' } } } };
  };
  assert.equal(await read_trae_selection(execute, ''), null);
  assert.equal(calls, 0);
  assert.equal(await read_trae_selection(execute, 'room-thread'), null);
  assert.equal(await read_trae_selection(async (_command, args) => ({
    code: 0, data: { threadId: 'other-thread', connectionId: args.connectionId, models: { builtin: { mode: 'auto' } } },
  }), 'room-thread'), null);
  assert.equal(await read_trae_selection(async () => { throw new Error('command unavailable'); }, 'room-thread'), null);
});

test('maps a turn’s model, context and tokens without padding missing fields', () => {
  assert.deepEqual(normalize_trae_turn({ model_name: 'observed-model', config_name: 'alias' }, {
    last_turn_total_tokens: 400, max_tokens: 8_000, input: 280, output: 120,
    cache_read_input_tokens: 0, cache_creation_input_tokens: 40,
  }), {
    settings: { model: 'observed-model' },
    usage: { context: { used: 400, window: 8_000 }, turn: { input: 280, output: 120, cache_read: 0, cache_write: 40 } },
  });
  assert.deepEqual(normalize_trae_turn(null, { last_turn_total_tokens: 63, max_tokens: 0, output: 7 }), {
    settings: {}, usage: { context: { used: 63 }, turn: { output: 7 } },
  });
});

test('ignores absent, malformed or aggregate usage instead of guessing per-turn counts', () => {
  assert.deepEqual(normalize_trae_turn(null, null), { settings: {}, usage: null });
  assert.deepEqual(normalize_trae_turn({}, {
    prompt_tokens_total: 80, completion_tokens_total: 10, max_tokens: 32_000, input: '80',
    cache_read_input_tokens: -1, output: Infinity,
  }), { settings: {}, usage: null });
});
