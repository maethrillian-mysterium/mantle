// Converts openapi.yaml components.schemas into a standalone JSON Schema bundle
// (src/generated/schemas.json) used by the runtime validators.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { parse } from 'yaml';

const doc = parse(readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8'));
const text = JSON.stringify({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://mantle.invalid/contract/v1',
  $defs: doc.components.schemas,
}).replaceAll('#/components/schemas/', '#/$defs/');
mkdirSync(new URL('../src/generated/', import.meta.url), { recursive: true });
writeFileSync(new URL('../src/generated/schemas.json', import.meta.url), JSON.stringify(JSON.parse(text), null, 2) + '\n');
