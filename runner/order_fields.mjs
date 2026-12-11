/**
 * Order definitions and the thin field tables shared by an order's input and its `result.json` (B1 first step).
 *
 * A field table maps each top-level key to `string`, `integer`, `boolean` or `string[]`; every listed field is
 * required and no other field is allowed. Bytes are checked before parsing: a size limit, strict UTF-8, one JSON value,
 * no duplicate keys, finite numbers and a bounded depth. Errors name the field path and the rule that failed.
 */
import { WORKFLOW_ID_PATTERN } from './workflows.mjs';

export const ORDER_BYTES = 64 * 1024;
export const FIELD_TYPES = ['string', 'integer', 'boolean', 'string[]'];
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_FIELDS = 32;
const MAX_DEPTH = 8;
const DEFINITION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TEMPLATE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const CARD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MEMBER_NAME = /^\w+?(?:-[0-9A-Za-z_]{1,16})?$/;

/** A refusal with a stable code and the field paths behind it. */
export function field_failure(code, errors) {
  return Object.assign(new Error(`${code}: ${errors.map(item => `${item.path} ${item.rule}`).join('; ')}`), { code, errors });
}

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Parse one JSON value with duplicate keys, non-finite numbers and excessive depth refused. */
function parse_strict(text) {
  let at = 0;
  const STRING = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const fail = rule => { throw field_failure('invalid_json', [{ path: `@${at}`, rule }]); };
  const space = () => { while (/[ \t\r\n]/.test(text[at] || '')) at += 1; };
  const token = pattern => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (!match) fail('syntax');
    at += match[0].length;
    return match[0];
  };
  const value = depth => {
    if (depth > MAX_DEPTH) fail('depth');
    space();
    const char = text[at];
    if (char === '{') {
      at += 1;
      const object = {};
      space();
      if (text[at] === '}') { at += 1; return object; }
      for (;;) {
        space();
        if (text[at] !== '"') fail('syntax');
        const key = JSON.parse(token(STRING));
        if (Object.hasOwn(object, key)) fail('duplicate_key');
        space();
        if (text[at] !== ':') fail('syntax');
        at += 1;
        // Defined as an own property, so a key such as "__proto__" stays data and is refused later as an extra field.
        Object.defineProperty(object, key, { value: value(depth + 1), enumerable: true, writable: true, configurable: true });
        space();
        if (text[at] === ',') { at += 1; continue; }
        if (text[at] === '}') { at += 1; return object; }
        fail('syntax');
      }
    }
    if (char === '[') {
      at += 1;
      const array = [];
      space();
      if (text[at] === ']') { at += 1; return array; }
      for (;;) {
        array.push(value(depth + 1));
        space();
        if (text[at] === ',') { at += 1; continue; }
        if (text[at] === ']') { at += 1; return array; }
        fail('syntax');
      }
    }
    if (char === '"') return JSON.parse(token(STRING));
    for (const [word, result] of [['true', true], ['false', false], ['null', null]]) {
      if (text.startsWith(word, at)) { at += word.length; return result; }
    }
    const number = Number(token(NUMBER));
    if (!Number.isFinite(number)) fail('number');
    return number;
  };
  const result = value(0);
  space();
  if (at !== text.length) fail('trailing');
  return result;
}

/** Decode and parse bytes as one JSON value; a UTF-8 byte order mark is allowed (Windows editors write one). */
export function parse_json_bytes(bytes, limit = ORDER_BYTES) {
  if (bytes.length > limit) throw field_failure('invalid_json', [{ path: '$', rule: 'max_bytes', limit }]);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw field_failure('invalid_json', [{ path: '$', rule: 'utf8' }]); }
  return parse_strict(text);
}

/** Check a field table itself: a non-empty object of known types. */
export function check_field_table(table, label) {
  const errors = [];
  if (!plain(table) || !Object.keys(table).length || Object.keys(table).length > MAX_FIELDS) return [{ path: label, rule: 'field_table' }];
  for (const [name, type] of Object.entries(table)) {
    if (!FIELD_NAME.test(name)) errors.push({ path: `${label}.${name}`, rule: 'field_name' });
    else if (!FIELD_TYPES.includes(type)) errors.push({ path: `${label}.${name}`, rule: 'field_type' });
  }
  return errors;
}

const TYPE_CHECKS = {
  string: value => typeof value === 'string',
  integer: value => Number.isSafeInteger(value),
  boolean: value => typeof value === 'boolean',
};

/** Check a parsed value against a field table; returns the errors (empty when it matches). */
export function check_fields(value, table) {
  if (!plain(value)) return [{ path: '$', rule: 'object' }];
  const errors = [];
  for (const [name, type] of Object.entries(table)) {
    const path = `$.${name}`;
    if (!Object.hasOwn(value, name)) { errors.push({ path, rule: 'required' }); continue; }
    const item = value[name];
    if (type === 'string[]') {
      if (!Array.isArray(item)) errors.push({ path, rule: 'type', expected: type });
      else item.forEach((entry, index) => { if (typeof entry !== 'string') errors.push({ path: `${path}[${index}]`, rule: 'type', expected: 'string' }); });
    } else if (!TYPE_CHECKS[type](item)) errors.push({ path, rule: 'type', expected: type });
  }
  for (const name of Object.keys(value)) if (!Object.hasOwn(table, name)) errors.push({ path: `$.${name}`, rule: 'additional' });
  return errors;
}

/** Parse bytes and check them against a table in one step, throwing the field errors with `code`. */
export function read_fields(bytes, table, code) {
  let value;
  try { value = parse_json_bytes(bytes); }
  catch (error) { throw field_failure(code, error.errors || [{ path: '$', rule: 'syntax' }]); }
  const errors = check_fields(value, table);
  if (errors.length) throw field_failure(code, errors);
  return value;
}

/** Check the owner's job definition file (B1 §9.1): exact keys, a workflow binding and two field tables. */
export function check_definition(definition) {
  const errors = [];
  const keys = ['id', 'template_id', 'workflow', 'input_fields', 'result_fields'];
  if (!plain(definition)) throw field_failure('invalid_definition', [{ path: '$', rule: 'object' }]);
  for (const key of keys) if (!Object.hasOwn(definition, key)) errors.push({ path: `$.${key}`, rule: 'required' });
  for (const key of Object.keys(definition)) if (!keys.includes(key)) errors.push({ path: `$.${key}`, rule: 'additional' });
  if (Object.hasOwn(definition, 'id') && !DEFINITION_ID.test(definition.id ?? '')) errors.push({ path: '$.id', rule: 'pattern' });
  if (Object.hasOwn(definition, 'template_id') && !TEMPLATE_ID.test(definition.template_id ?? '')) errors.push({ path: '$.template_id', rule: 'pattern' });
  const workflow = definition.workflow;
  if (Object.hasOwn(definition, 'workflow')) {
    if (!plain(workflow) || Object.keys(workflow).some(key => !['id', 'members'].includes(key))) errors.push({ path: '$.workflow', rule: 'object' });
    else {
      if (!WORKFLOW_ID_PATTERN.test(workflow.id ?? '')) errors.push({ path: '$.workflow.id', rule: 'pattern' });
      if (!plain(workflow.members) || !Object.keys(workflow.members).length) errors.push({ path: '$.workflow.members', rule: 'object' });
      else for (const [card, name] of Object.entries(workflow.members)) {
        if (!CARD_ID.test(card) || typeof name !== 'string' || !MEMBER_NAME.test(name)) errors.push({ path: `$.workflow.members.${card}`, rule: 'binding' });
      }
    }
  }
  for (const key of ['input_fields', 'result_fields']) if (Object.hasOwn(definition, key)) errors.push(...check_field_table(definition[key], `$.${key}`));
  if (errors.length) throw field_failure('invalid_definition', errors);
  return definition;
}

/** Key-sorted JSON, so the same content always hashes the same. */
export function canonical_json(value) {
  if (Array.isArray(value)) return `[${value.map(canonical_json).join(',')}]`;
  if (plain(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical_json(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
