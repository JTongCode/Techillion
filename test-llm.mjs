// Run with:  node test-llm.mjs
// Sends a tiny request to OpenRouter in three ways and prints exactly what comes back,
// so you can see which setting (key, model, provider pin, reasoning flag) is failing.

import 'dotenv/config';

const key = process.env.OPENROUTER_API_KEY;
const model = process.env.LLM_MODEL || 'nvidia/nemotron-3-ultra-550b-a55b:free';

console.log('Key loaded from .env:', key ? `yes (starts with ${key.slice(0, 8)}..., ${key.length} chars)` : 'NO, check your .env file');
console.log('Model:', model, '\n');
if (!key) process.exit(1);

const variants = {
  '1. Exactly what server.js sends (reasoning off + provider pinned to nvidia)': {
    reasoning: { enabled: false },
    provider: { only: ['nvidia'], allow_fallbacks: false },
  },
  '2. No provider pin': {
    reasoning: { enabled: false },
  },
  '3. Bare request (no reasoning flag, no provider pin)': {},
};

for (const [name, extra] of Object.entries(variants)) {
  console.log(name);
  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with only this JSON: {"ok": true}' }],
        max_tokens: 200,
        ...extra,
      }),
    });
    const body = await res.text();
    console.log(`  HTTP ${res.status}`);
    console.log('  ' + body.slice(0, 400).replace(/\n/g, ' '), '\n');
  } catch (e) {
    console.log('  Network error:', e.message, '\n');
  }
}
