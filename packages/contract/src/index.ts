import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import schemas from './generated/schemas.json' with { type: 'json' };
import type { components } from './generated/schema.js';

export type CreateRequest = components['schemas']['CreateRequest'];
export type CreateResponse = components['schemas']['CreateResponse'];
export type RequestStatus = components['schemas']['RequestStatus'];
export type CallbackPayload = components['schemas']['CallbackPayload'];
export type Policy = components['schemas']['Policy'];
export type ExpiryAction = components['schemas']['ExpiryAction'];

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const ajv = new Ajv2020({ allErrors: true, strict: false });
(addFormats as unknown as (a: Ajv2020) => void)(ajv);
ajv.addSchema(schemas);

function makeValidator<T>(def: string): (data: unknown) => ValidationResult<T> {
  const validate = ajv.getSchema(`${schemas.$id}#/$defs/${def}`);
  if (!validate) throw new Error(`schema ${def} not found`);
  return (data) => {
    if (validate(data)) return { ok: true, value: data as T };
    return {
      ok: false,
      errors: (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`),
    };
  };
}

export const validateCreateRequest = makeValidator<CreateRequest>('CreateRequest');
export const validateCreateResponse = makeValidator<CreateResponse>('CreateResponse');
export const validateRequestStatus = makeValidator<RequestStatus>('RequestStatus');
export const validateCallbackPayload = makeValidator<CallbackPayload>('CallbackPayload');
export const validatePolicy = makeValidator<Policy>('Policy');
