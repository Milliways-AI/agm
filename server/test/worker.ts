// Test-only entry point: production builds use src/index.ts directly and never
// include this route or clock override. Control the clock inside workerd, not
// Vitest's separate Node process; advancing it requires no sleeps or retries.
import worker from '../src/index';
import type { Env } from '../src/common';

const realNow = Date.now;
let testTime: number | null = null;
Date.now = () => testTime ?? realNow();

export default {
  async fetch(request: Request, env: Env) {
    if (new URL(request.url).pathname === '/__test/clock' && request.method === 'POST') {
      const value = await request.json();
      if (value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value)))
        return new Response('Invalid test clock', { status: 400 });
      testTime = value as number | null;
      return new Response(null, { status: 204 });
    }
    return worker.fetch(request, env);
  },
};
