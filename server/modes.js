// The only cost/performance settings in the system. The user picks a mode;
// everything below follows from it.

export const MODELS = {
  // USD per million tokens. Check https://platform.claude.com/docs/en/about-claude/pricing when changing models.
  'claude-haiku-5-5': { name: 'Haiku', in: 0.1, out: 0.5, read: 0.01, longAt: 100_000, longX: 5, fallback: false },
  'claude-sonnet-5-6': { name: 'Sonnet', in: 2, out: 10, read: 0.1, fallback: true },
  'claude-opus-5-6': { name: 'Opus', in: 4, out: 20, read: 0.2, fallback: true },
};
const [HAIKU, SONNET, OPUS] = Object.keys(MODELS);
const UNKNOWN = { name: 'Fallback', in: 5, out: 25, read: 0.5 }; // a refusal fallback may serve another model
const SEARCH_USD = 0.01;

export const MODES = {
  save: {
    label: 'Save', budget: 0.5, effort: 'low', turns: 12, maxOut: 8000, searches: 3,
    plan: null, easy: HAIKU, hard: HAIKU, check: [HAIKU, 'low'], checkEveryStep: false,
  },
  balanced: {
    label: 'Balanced', budget: 2, effort: 'medium', turns: 20, maxOut: 16000, searches: 5,
    plan: [OPUS, 'medium'], easy: HAIKU, hard: SONNET, check: [SONNET, 'low'], checkEveryStep: true,
  },
  best: {
    label: 'Best', budget: 10, effort: 'high', turns: 40, maxOut: 32000, searches: 10,
    plan: [OPUS, 'high'], easy: OPUS, hard: OPUS, check: [OPUS, 'medium'], checkEveryStep: true,
  },
};

export const nextModelUp = m => ({ [HAIKU]: SONNET, [SONNET]: OPUS })[m] ?? m;
export const modelInfo = id => MODELS[id] ?? UNKNOWN;

function price(id, u) {
  const m = modelInfo(id);
  const read = u.cache_read_input_tokens ?? 0, write = u.cache_creation_input_tokens ?? 0, fresh = u.input_tokens ?? 0;
  const x = m.longAt && read + write + fresh > m.longAt ? m.longX : 1;
  return (x * (fresh * m.in + write * m.in * 1.25 + read * m.read + (u.output_tokens ?? 0) * m.out)) / 1e6;
}

/** Actual cost of a response, including any refused attempt before a fallback. */
export function costOf(model, usage) {
  const parts = usage.iterations?.length ? usage.iterations.map(i => price(i.model ?? model, i)) : [price(model, usage)];
  return parts.reduce((a, b) => a + b, 0) + (usage.server_tool_use?.web_search_requests ?? 0) * SEARCH_USD;
}

/** Deliberately pessimistic: about 3 characters a token, nothing cached. */
export function estimateInput(model, body) {
  const m = modelInfo(model), tokens = JSON.stringify(body).length / 3;
  return (tokens * m.in * 1.25 * (m.longAt && tokens > m.longAt ? m.longX : 1)) / 1e6;
}
