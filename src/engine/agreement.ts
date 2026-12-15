// The agreement key of a typed output: what a comparison (CONTEXT.md, Agreement) compares between a trial and the
// recorded call. The key holds every enum and constant value, every id-like string and every array's length, found from
// the output's JSON Schema; free text, numbers and booleans are left out. Array indices are written `[]`.

type Json = Record<string, unknown>;

const TICKET_KEY = /^[A-Z][A-Z0-9]*-\d+$/;
const FINDING_ID = /^[A-Z]{1,3}\d+$/;
const ID_NAME = /^(id|key)$|(Id|Ids|Key|Keys)$/;

export interface AgreementKey {
  readonly key: string;
  readonly fields: string[];
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function resolve(schema: unknown, root: Json): Json {
  let current = isObject(schema) ? schema : {};
  for (let hops = 0; hops < 20 && typeof current.$ref === 'string'; hops++) {
    const ref: string = current.$ref;
    if (!ref.startsWith('#/')) return {};
    let target: unknown = root;
    for (const part of ref.slice(2).split('/')) target = isObject(target) ? target[part] : undefined;
    current = isObject(target) ? target : {};
  }
  return current;
}

function matches(schema: Json, value: unknown, root: Json): boolean {
  if ('const' in schema) return JSON.stringify(schema.const) === JSON.stringify(value);
  if (Array.isArray(schema.enum)) return schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value));
  const branches = (schema.anyOf ?? schema.oneOf) as unknown[] | undefined;
  if (Array.isArray(branches)) return branches.some((b) => matches(resolve(b, root), value, root));
  switch (schema.type) {
    case 'object': {
      if (!isObject(value)) return false;
      const props = isObject(schema.properties) ? schema.properties : {};
      for (const [name, sub] of Object.entries(props)) {
        const s = resolve(sub, root);
        if (('const' in s || Array.isArray(s.enum)) && !matches(s, value[name], root)) return false;
      }
      return true;
    }
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
    case 'integer':
      return typeof value === 'number';
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

/** The branch of a union the value belongs to: the first it matches, else the first. */
function branchOf(schema: Json, value: unknown, root: Json): Json {
  const branches = (schema.anyOf ?? schema.oneOf) as unknown[] | undefined;
  if (!Array.isArray(branches) || branches.length === 0) return schema;
  const resolved = branches.map((b) => resolve(b, root));
  const hit = resolved.find((b) => matches(b, value, root)) ?? resolved[0] ?? {};
  return branchOf(hit, value, root);
}

interface Collected {
  readonly entries: [string, string][];
  readonly fields: Set<string>;
}

function walk(schemaIn: unknown, value: unknown, path: string, name: string, root: Json, into: Collected): void {
  const schema = branchOf(resolve(schemaIn, root), value, root);
  if (Array.isArray(value)) {
    into.entries.push([`${path}.length`, String(value.length)]);
    into.fields.add(`${path}.length`);
    const items = schema.items;
    if (value.every((v) => isObject(v))) {
      const keys = value.map((element) => {
        const sub: Collected = { entries: [], fields: into.fields };
        walk(items, element, `${path}[]`, name, root, sub);
        return JSON.stringify(sub.entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      });
      if (keys.length > 0) into.entries.push([`${path}[]`, keys.sort().join('|')]);
      return;
    }
    const sub: Collected = { entries: [], fields: new Set() };
    for (const element of value) walk(items, element, `${path}[]`, name, root, sub);
    for (const f of sub.fields) into.fields.add(f);
    const byPath = new Map<string, string[]>();
    for (const [p, v] of sub.entries) byPath.set(p, [...(byPath.get(p) ?? []), v]);
    for (const [p, values] of byPath) into.entries.push([p, values.sort().join('|')]);
    return;
  }
  if (isObject(value)) {
    const props = isObject(schema.properties) ? schema.properties : {};
    for (const [prop, v] of Object.entries(value)) {
      walk(props[prop], v, path === '' ? prop : `${path}.${prop}`, prop, root, into);
    }
    return;
  }
  const enumerated = 'const' in schema || Array.isArray(schema.enum);
  const idLike = typeof value === 'string' && (ID_NAME.test(name) || TICKET_KEY.test(value) || FINDING_ID.test(value));
  if (enumerated || idLike) {
    into.entries.push([path, JSON.stringify(value)]);
    into.fields.add(path);
  }
}

/** The agreement key of `output` under its JSON Schema, and the sorted, distinct paths it compared. */
export function agreementKey(schema: Record<string, unknown>, output: unknown): AgreementKey {
  const collected: Collected = { entries: [], fields: new Set() };
  if (output !== undefined) walk(schema, output, '', '', schema, collected);
  const entries = collected.entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { key: JSON.stringify(entries), fields: [...collected.fields].sort() };
}

/** Whether two calls agree: the same outcome and the same agreement key. */
export function agrees(a: { outcome: string; key: string }, b: { outcome: string; key: string }): boolean {
  return a.outcome === b.outcome && a.key === b.key;
}
