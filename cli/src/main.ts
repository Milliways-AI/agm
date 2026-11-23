#!/usr/bin/env node
import { run } from './run.js';
import { redact } from './client.js';

run(process.argv.slice(2)).catch((error) => {
  process.stderr.write(
    redact(`agm: ${error instanceof Error ? error.message : 'Command failed.'}\n`),
  );
  process.exitCode = 1;
});
