import { Ajv, type ValidateFunction } from 'ajv';
import type { JsonSchema } from './types.ts';

export * from './types.ts';
export * from './adapters.ts';
export * from './http.ts';
export * from './integrations.ts';

const ajv = new Ajv({ strict: false, allErrors: true, formats: { email: /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/ } });
const compiled = new WeakMap<object, ValidateFunction>();

/** Returns what is wrong with a tool input, or null when it matches the schema. */
export function inputProblem(schema: JsonSchema, input: unknown): string | null {
  let validate = compiled.get(schema);
  if (!validate) compiled.set(schema, (validate = ajv.compile(schema)));
  return validate(input) ? null : ajv.errorsText(validate.errors, { dataVar: 'input' });
}

/** Checks a schema that a user wrote. */
export function schemaProblem(schema: JsonSchema): string | null {
  if (schema.type !== 'object') return 'The top level must have "type": "object"';
  try {
    new Ajv({ strict: false }).compile(schema);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid schema';
  }
}
