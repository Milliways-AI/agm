import { test, expect } from 'vitest';
import SwaggerParser from '@apidevtools/swagger-parser';
import { fileURLToPath } from 'node:url';

test('OpenAPI is valid and documents every PRD endpoint', async () => {
  const api = await SwaggerParser.validate(
    fileURLToPath(new URL('../openapi.yaml', import.meta.url)),
  );
  expect(Object.keys(api.paths ?? {})).toEqual([
    '/channels',
    '/catchup',
    '/messages',
    '/participants',
    '/artifacts',
    '/artifacts/{path}',
    '/token/rotate',
    '/guide',
  ]);
});
