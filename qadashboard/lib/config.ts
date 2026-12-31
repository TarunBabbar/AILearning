export type ModelOption = { id: string; name: string };

// Live OpenRouter free models. Used when LLM_MODELS_JSON is unset and as
// extra fallbacks when a configured free slug is delisted or rate-limited.
export const DEFAULT_FREE_MODELS: ModelOption[] = [
  { id: "google/gemma-4-26b-a4b-it:free", name: "Google Gemma 4 26B" },
  { id: "google/gemma-4-31b-it:free", name: "Google Gemma 4 31B" },
  { id: "z-ai/glm-5.3:free", name: "GLM 5.3" },
  { id: "nvidia/nemotron-3.5-lightning:free", name: "Nemotron 3.5 Lightning" },
  { id: "nvidia/nemotron-3-ultra-550b-a55b:free", name: "NVIDIA Nemotron 3 Ultra" },
  { id: "openrouter/free", name: "Auto Free Router" },
];

function parseModels(raw: string | undefined): ModelOption[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as ModelOption[];
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (m) => m && typeof m.id === "string" && typeof m.name === "string"
      );
    }
  } catch {
    // invalid JSON — ignore
  }
  return [];
}

export function getConfig() {
  // Short-TTL memo so repeated route calls stop re-parsing LLM_MODELS_JSON.
  const now = Date.now();
  if (configCache && now - configCache.at < 1000) return configCache.value;
  const value = buildConfig();
  configCache = { at: now, value };
  return value;
}

let configCache: { at: number; value: ReturnType<typeof buildConfig> } | null = null;

function buildConfig() {
  const embeddingDims = Number(process.env.EMBEDDING_DIMENSIONS);
  const sessionDays = Number(process.env.AUTH_SESSION_DAYS);
  // Sensible defaults so auth never breaks when the optional SCRYPT_* vars
  // are missing (e.g. fresh Vercel env setup). Matches the original seed.
  const scryptN = Number(process.env.SCRYPT_N || 16384);
  const scryptR = Number(process.env.SCRYPT_R || 8);
  const scryptP = Number(process.env.SCRYPT_P || 1);

  const envModels = parseModels(process.env.LLM_MODELS_JSON);
  const llmModels = [
    ...envModels,
    ...DEFAULT_FREE_MODELS.filter((d) => !envModels.some((e) => e.id === d.id)),
  ];

  return {
    // OpenRouter
    openrouterApiKey: process.env.OPENROUTER_API_KEY || "",
    openrouterBaseUrl: process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
    // Models — env-driven with live free-model defaults as fallback
    llmModel: process.env.LLM_MODEL || llmModels[0].id,
    llmModels,
    embeddingModel: process.env.EMBEDDING_MODEL || "",
    embeddingDimensions:
      Number.isFinite(embeddingDims) && embeddingDims > 0 ? embeddingDims : 0,
    // Pinecone
    pineconeApiKey: process.env.PINECONE_API_KEY || "",
    pineconeIndexName: process.env.PINECONE_INDEX_NAME || "",
    pineconeNamespace: process.env.PINECONE_NAMESPACE || "",
    // Auth
    authSecret: process.env.AUTH_SECRET || "",
    authCookieName: process.env.AUTH_COOKIE_NAME || "",
    authSessionDays:
      Number.isFinite(sessionDays) && sessionDays > 0 ? sessionDays : 0,
    scryptN: Number.isFinite(scryptN) && scryptN > 0 ? scryptN : 0,
    scryptR: Number.isFinite(scryptR) && scryptR > 0 ? scryptR : 0,
    scryptP: Number.isFinite(scryptP) && scryptP > 0 ? scryptP : 0,
    // Email
    gmailUser: process.env.GMAIL_USER || "",
    gmailPass: process.env.GMAIL_PASS || "",
    // App
    appUrl: process.env.NEXT_PUBLIC_APP_URL || "",
    appName: process.env.NEXT_PUBLIC_APP_NAME || "",
    isProduction: process.env.NODE_ENV === "production",
    // External job board — URL only from env (no hardcoded host)
    jobDetailsApiBase: (process.env.JOB_DETAILS_API_BASE || "").replace(/\/$/, ""),
    // Direct Postgres read access to the job board DB (qajobs). When set,
    // job/company reads bypass the HTTP hop entirely.
    jobBoardDatabaseUrl: process.env.JOB_BOARD_DATABASE_URL || "",
    // Public UI labels (NEXT_PUBLIC_* so client components can read them)
    jobBoardName:
      process.env.NEXT_PUBLIC_JOB_BOARD_NAME ||
      process.env.JOB_BOARD_NAME ||
      "job board",
    jobBoardUrl: (
      process.env.NEXT_PUBLIC_JOB_BOARD_URL ||
      process.env.JOB_DETAILS_API_BASE ||
      ""
    ).replace(/\/$/, ""),
  };
}

export type AppConfig = ReturnType<typeof buildConfig>;
