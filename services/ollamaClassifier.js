const ALLOWED_CATEGORIES = ['Arts', 'Community', 'Family', 'Sports'];
const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434/api/generate';
const DEFAULT_OLLAMA_MODEL = 'llama3.2:3b';
const DEFAULT_TIMEOUT_MS = 4000;

export function isOllamaClassifierEnabled(override) {
  if (typeof override === 'boolean') return override;
  const raw = String(process.env.OLLAMA_CLASSIFIER_ENABLED || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function parseOllamaCategory(responseText) {
  const raw = String(responseText || '').trim();
  if (!raw) return null;
  for (const cat of ALLOWED_CATEGORIES) {
    if (new RegExp(`\\b${cat}\\b`, 'i').test(raw)) {
      return cat;
    }
  }
  return null;
}

/**
 * Optional local Ollama zero-shot fallback for ambiguous events.
 * Returns { category, classification_source, classifier_version } or null on skip/failure.
 */
export async function classifyWithOllama(event, {
  enabled,
  url = process.env.OLLAMA_URL || DEFAULT_OLLAMA_URL,
  model = process.env.OLLAMA_MODEL || DEFAULT_OLLAMA_MODEL,
  timeoutMs = Number(process.env.OLLAMA_TIMEOUT_MS || DEFAULT_TIMEOUT_MS),
} = {}) {
  if (!isOllamaClassifierEnabled(enabled)) return null;

  const prompt = [
    'Classify this Southeast Saskatchewan community event into exactly ONE of:',
    'Arts, Community, Family, Sports.',
    'Reply with ONLY the single category word.',
    '',
    `Title: ${event?.title || ''}`,
    `Venue: ${event?.location || ''}`,
    `Municipality: ${event?.municipality || ''}`,
    `Source: ${event?.source_name || ''}`,
    `Description: ${String(event?.description || '').slice(0, 400)}`,
  ].join('\n');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(250, timeoutMs));

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        prompt,
        stream: false,
        options: { temperature: 0 },
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const category = parseOllamaCategory(data?.response);
    if (!category) return null;
    return {
      category,
      classification_source: 'llm_fallback',
      classifier_version: `ollama:${model}`,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
