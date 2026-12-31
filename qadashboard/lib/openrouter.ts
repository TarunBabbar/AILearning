import { getConfig } from "./config";

// Free-model hard guard: refuse any model id that is not a free endpoint.
export function assertFreeModel(model: string): void {
  if (!model.endsWith(":free")) {
    throw new Error(`Model "${model}" is not a free model. Only :free models are allowed.`);
  }
}

export function getApiKey(): string {
  const cfg = getConfig();
  if (!cfg.openrouterApiKey) {
    throw new Error("OPENROUTER_API_KEY not configured");
  }
  return cfg.openrouterApiKey;
}

function resolveModel(model?: string): string {
  const cfg = getConfig();
  const id = model || cfg.llmModel;
  if (!id) throw new Error("LLM_MODEL not configured");
  assertFreeModel(id);
  return id;
}

// Requested model first, then the other configured/live free models. Lets a
// delisted (404) or rate-limited (429) free slug fall through to a working one.
function candidateModels(model?: string): string[] {
  const cfg = getConfig();
  const primary = resolveModel(model);
  const rest = cfg.llmModels
    .map((m) => m.id)
    .filter((id) => id !== primary && id.endsWith(":free"));
  return [primary, ...rest];
}

function baseUrl(): string {
  const cfg = getConfig();
  if (!cfg.openrouterBaseUrl) {
    throw new Error("OPENROUTER_BASE_URL not configured");
  }
  return cfg.openrouterBaseUrl;
}

function headers() {
  const cfg = getConfig();
  return {
    Authorization: `Bearer ${getApiKey()}`,
    "Content-Type": "application/json",
    "HTTP-Referer": cfg.appUrl,
    "X-Title": cfg.appName,
  };
}

export async function chatCompletion(
  messages: { role: string; content: string }[],
  model?: string,
  temperature = 0.7,
  maxTokens = 4096,
  timeoutMs = 60_000
): Promise<string> {
  let lastError = "OpenRouter request failed";

  for (const candidate of candidateModels(model)) {
    try {
      const res = await fetch(`${baseUrl()}/chat/completions`, {
        method: "POST",
        headers: headers(),
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model: candidate,
          messages,
          temperature,
          max_tokens: maxTokens,
        }),
      });

      if (!res.ok) {
        const err = await res.text().catch(() => "unknown error");
        lastError = `OpenRouter error ${res.status}: ${err}`;
        if (res.status === 401 || res.status === 403) break;
        continue;
      }

      const data = await res.json();
      const content = data.choices?.[0]?.message?.content || "";
      if (content.trim()) return content;
      lastError = `OpenRouter returned an empty response for ${candidate}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  throw new Error(lastError);
}

export async function* chatCompletionStream(
  messages: { role: string; content: string }[],
  model?: string,
  temperature = 0.7,
  maxTokens = 4096
): AsyncGenerator<string> {
  let lastError = "OpenRouter request failed";

  for (const candidate of candidateModels(model)) {
    let res: Response;
    try {
      res = await fetch(`${baseUrl()}/chat/completions`, {
        method: "POST",
        headers: headers(),
        signal: AbortSignal.timeout(120_000),
        body: JSON.stringify({
          model: candidate,
          messages,
          temperature,
          max_tokens: maxTokens,
          stream: true,
        }),
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      continue;
    }

    if (!res.ok) {
      const err = await res.text().catch(() => "unknown error");
      lastError = `OpenRouter error ${res.status}: ${err}`;
      if (res.status === 401 || res.status === 403) break;
      continue;
    }

    const reader = res.body?.getReader();
    if (!reader) {
      lastError = "No response body";
      continue;
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let yielded = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed === "data: [DONE]") continue;
          if (!trimmed.startsWith("data: ")) continue;

          try {
            const json = JSON.parse(trimmed.slice(6));
            const content = json.choices?.[0]?.delta?.content;
            if (content) {
              yielded = true;
              yield content;
            }
          } catch {
            // skip malformed chunks
          }
        }
      }
    } catch (err) {
      if (yielded) throw err;
      lastError = err instanceof Error ? err.message : String(err);
      continue;
    }

    if (yielded) return;
    lastError = `OpenRouter returned an empty stream for ${candidate}`;
  }

  throw new Error(lastError);
}
