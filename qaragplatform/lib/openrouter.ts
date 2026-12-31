const OPENROUTER_BASE = 'https://openrouter.ai/api/v1'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

// Ordered: the first entry is the default (see DEFAULT_MODEL). Slugs rotate on
// OpenRouter, so these were checked against the live free list; a plain instruct
// model leads because reasoning models can spend the whole token budget on hidden
// reasoning and return no answer at all.
export const FREE_MODELS = [
  { id: 'google/gemma-4-26b-a4b-it:free', name: 'Google Gemma 4 26B', description: 'Fast general instruct model - best default for RAG Q&A' },
  { id: 'google/gemma-4-31b-it:free', name: 'Google Gemma 4 31B', description: 'Dense 31B general instruct model' },
  { id: 'z-ai/glm-5.3:free', name: 'GLM 5.3', description: 'Strong general model for Q&A and citations' },
  { id: 'nvidia/nemotron-3.5-lightning:free', name: 'Nemotron 3.5 Lightning', description: 'Fast 1M-context model' },
  { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', name: 'NVIDIA Nemotron 3 Ultra', description: '550B MoE reasoning model' },
  { id: 'openrouter/free', name: 'Auto Free Router', description: 'Lets OpenRouter pick a free model automatically' },
]

export const DEFAULT_MODEL = FREE_MODELS[0].id

export async function chatCompletion(
  messages: ChatMessage[],
  model: string = DEFAULT_MODEL,
  temperature: number = 0.7
): Promise<string> {
  const apiKey = process.env.OPENROUTER_API_KEY || ''
  // Unknown/retired slugs (e.g. an old cached browser bundle) fall back to the
  // current default. If a free model is rate-limited (429) or delisted (404),
  // try the rest of the free list before giving up.
  const requested = FREE_MODELS.some(m => m.id === model) ? model : DEFAULT_MODEL
  const candidates = [requested, ...FREE_MODELS.map(m => m.id).filter(id => id !== requested)]
  let lastError = 'All free models failed'

  for (const candidate of candidates) {
    try {
      const res = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          'HTTP-Referer': 'https://qa-rag-platform.vercel.app',
          'X-Title': 'QA RAG Platform',
        },
        body: JSON.stringify({
          model: candidate,
          messages,
          temperature,
          max_tokens: 4096,
        }),
      })

      if (!res.ok) {
        const err = await res.text()
        lastError = `OpenRouter API error ${res.status}: ${err}`
        continue
      }

      const data = await res.json()
      const content = data.choices?.[0]?.message?.content || ''
      if (content.trim()) return content
      lastError = `OpenRouter returned an empty response for ${candidate}`
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
  }

  throw new Error(lastError)
}
