import { homedir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "./index-db";
import type { WorkspaceConfig } from "./workspace";

export interface RuntimeConnections {
  embedding: {
    provider: "openai-compatible";
    endpoint: string;
    model: string;
    apiKey?: string;
    maxInputTokens: number;
    dimensions?: number;
    inputType?: string;
    queryInputType?: string;
    queryInstruction?: string;
    documentPrefix?: string;
    truncate?: string;
    providerModelId: string;
    embeddingModelId: string;
    modelIdAdoptedFromConfig: boolean;
  };
  strata: {
    baseUrl: string;
    model: string;
    apiKey: string;
  };
  configPaths: {
    wikiIndexPath: string | null;
    wikiAssetDir: string | null;
    wikiSlot: string | null;
  };
}

export interface EmbeddedPassage {
  vector: Float32Array;
  dimensions: number;
  inputMetadata: string;
}

export interface WikiEmbedder {
  modelId: string;
  start(): Promise<void>;
  embedPassages(texts: readonly string[], batchSize?: number): Promise<EmbeddedPassage[]>;
  close(): Promise<void>;
}

const WIKI_MODEL_SUFFIX_RE = /^[a-f0-9]{64}$/;

function normalizeV1BaseUrl(raw: string): string {
  const trimmed = raw.replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

export async function resolveRuntimeConnections(
  ws: WorkspaceConfig,
): Promise<RuntimeConnections> {
  const { loadPluginConfigDetailed } = await import(
    join(ws.plugin_repo, "packages/plugin/src/config/index.ts")
  );
  const { OpenAICompatibleEmbeddingProvider } = await import(
    join(ws.plugin_repo, "packages/plugin/src/features/magic-context/memory/embedding-openai.ts")
  );
  const { resolveEmbeddingTextPrefixes } = await import(
    join(
      ws.plugin_repo,
      "packages/plugin/src/features/magic-context/memory/embedding-model-match.ts",
    )
  );

  const loaded = loadPluginConfigDetailed(homedir(), false);
  const cfg = loaded.config as Record<string, any>;
  const emb = cfg.embedding as Record<string, any> | undefined;
  if (!emb || emb.provider !== "openai-compatible") {
    throw new Error(
      `Unsupported or missing embedding config in magic-context.jsonc (provider=${String(emb?.provider)})`,
    );
  }
  if (typeof emb.endpoint !== "string" || !emb.endpoint.trim()) {
    throw new Error("embedding.endpoint is missing in magic-context.jsonc");
  }
  if (typeof emb.model !== "string" || !emb.model.trim()) {
    throw new Error("embedding.model is missing in magic-context.jsonc");
  }

  const maxInputTokens =
    typeof emb.max_input_tokens === "number" && Number.isSafeInteger(emb.max_input_tokens)
      ? emb.max_input_tokens
      : 8000;

  const provider = new OpenAICompatibleEmbeddingProvider({
    endpoint: emb.endpoint,
    model: emb.model,
    apiKey: emb.api_key,
    inputType: emb.input_type,
    queryInputType: emb.query_input_type,
    queryInstruction: emb.query_instruction,
    documentPrefix: emb.document_prefix,
    truncate: emb.truncate,
    dimensions: emb.dimensions,
    maxInputTokens,
  });

  const providerModelId: string = provider.modelId;
  const configuredWikiModelId =
    typeof cfg.wiki?.embedding_model_id === "string" ? cfg.wiki.embedding_model_id : null;
  const marker = ":wiki-input:";
  let embeddingModelId: string;
  let modelIdAdoptedFromConfig = false;

  if (
    configuredWikiModelId &&
    configuredWikiModelId.startsWith(`${providerModelId}${marker}`) &&
    WIKI_MODEL_SUFFIX_RE.test(
      configuredWikiModelId.slice(providerModelId.length + marker.length),
    )
  ) {
    embeddingModelId = configuredWikiModelId;
    modelIdAdoptedFromConfig = true;
  } else {
    const prefixes = resolveEmbeddingTextPrefixes(emb.model);
    const recipeHash = sha256Hex(
      JSON.stringify({
        maxInputTokens,
        documentPrefix: emb.document_prefix ?? prefixes.documentPrefix,
        queryPrefix: emb.query_instruction ?? prefixes.queryPrefix,
        inputType: emb.input_type ?? null,
        queryInputType: emb.query_input_type ?? null,
        truncate: emb.truncate ?? null,
        version: 1,
      }),
    );
    embeddingModelId = `${providerModelId}${marker}${recipeHash}`;
  }

  await provider.dispose();

  const strataAsk = cfg.memory?.strata_ask as Record<string, any> | undefined;
  const strataRawUrl =
    (typeof strataAsk?.base_url === "string" && strataAsk.base_url.trim()) ||
    "http://127.0.0.1:8080";
  const strataModel =
    (typeof strataAsk?.model === "string" && strataAsk.model.trim()) ||
    "qwen3.8-flash-next-nvfp4";
  const strataApiKey =
    (typeof strataAsk?.api_key === "string" && strataAsk.api_key) ||
    process.env.STRATA_API_KEY ||
    "";

  return {
    embedding: {
      provider: "openai-compatible",
      endpoint: emb.endpoint,
      model: emb.model,
      apiKey: emb.api_key,
      maxInputTokens,
      dimensions: emb.dimensions,
      inputType: emb.input_type,
      queryInputType: emb.query_input_type,
      queryInstruction: emb.query_instruction,
      documentPrefix: emb.document_prefix,
      truncate: emb.truncate,
      providerModelId,
      embeddingModelId,
      modelIdAdoptedFromConfig,
    },
    strata: {
      baseUrl: normalizeV1BaseUrl(strataRawUrl),
      model: strataModel,
      apiKey: strataApiKey,
    },
    configPaths: {
      wikiIndexPath: typeof cfg.wiki?.index_path === "string" ? cfg.wiki.index_path : null,
      wikiAssetDir: typeof cfg.wiki?.asset_dir === "string" ? cfg.wiki.asset_dir : null,
      wikiSlot: typeof cfg.wiki?.slot === "string" ? cfg.wiki.slot : null,
    },
  };
}

export async function createWikiEmbedder(
  ws: WorkspaceConfig,
  conn: RuntimeConnections,
): Promise<WikiEmbedder> {
  const { OpenAICompatibleEmbeddingProvider } = await import(
    join(ws.plugin_repo, "packages/plugin/src/features/magic-context/memory/embedding-openai.ts")
  );
  const { resolveEmbeddingTextPrefixes } = await import(
    join(
      ws.plugin_repo,
      "packages/plugin/src/features/magic-context/memory/embedding-model-match.ts",
    )
  );

  const e = conn.embedding;
  const provider = new OpenAICompatibleEmbeddingProvider({
    endpoint: e.endpoint,
    model: e.model,
    apiKey: e.apiKey,
    inputType: e.inputType,
    queryInputType: e.queryInputType,
    queryInstruction: e.queryInstruction,
    documentPrefix: e.documentPrefix,
    truncate: e.truncate,
    dimensions: e.dimensions,
    maxInputTokens: e.maxInputTokens,
  });

  const prefixes = resolveEmbeddingTextPrefixes(e.model);
  const documentPrefix = e.documentPrefix ?? prefixes.documentPrefix;

  return {
    modelId: e.embeddingModelId,
    async start() {
      const ok = await provider.initialize();
      if (!ok) {
        const reason = provider.getLastFailureReason()?.message ?? "unknown reason";
        throw new Error(`Failed to initialize embedding provider (${e.endpoint}): ${reason}`);
      }
    },
    async embedPassages(texts: readonly string[], batchSize = 16): Promise<EmbeddedPassage[]> {
      const results: EmbeddedPassage[] = [];
      for (let i = 0; i < texts.length; i += batchSize) {
        const batch = texts.slice(i, i + batchSize);
        const vectors = await provider.embedBatch([...batch], undefined, "passage");
        if (!Array.isArray(vectors) || vectors.length !== batch.length) {
          throw new Error(`Embedding batch returned mismatched count (${vectors?.length} vs ${batch.length})`);
        }
        for (let j = 0; j < batch.length; j++) {
          const vec = vectors[j];
          if (!(vec instanceof Float32Array) || vec.length === 0) {
            const fail = provider.getLastFailureReason()?.message ?? "null or empty vector";
            throw new Error(`Embedding failed at item ${i + j}: ${fail}`);
          }
          for (let k = 0; k < vec.length; k++) {
            if (!Number.isFinite(vec[k]!)) {
              throw new Error(`Non-finite embedding value at item ${i + j}`);
            }
          }
          const rawText = batch[j]!;
          results.push({
            vector: vec,
            dimensions: vec.length,
            inputMetadata: JSON.stringify({
              model: e.model,
              original_sha256: sha256Hex(rawText),
              original_bytes: Buffer.byteLength(rawText, "utf8"),
              has_document_prefix: documentPrefix.length > 0,
              max_input_tokens: e.maxInputTokens,
            }),
          });
        }
      }
      return results;
    },
    async close() {
      await provider.dispose();
    },
  };
}
