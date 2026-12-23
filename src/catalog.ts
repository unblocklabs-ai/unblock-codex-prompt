import { join } from "node:path";
import { parseTOML, getStaticTOMLValue } from "toml-eslint-parser";
import { readEnrollment, recordedCodexHome, readOptional, replaceFile, sha256, withLock } from "./manager.js";
import { agentCodexHome } from "./codex-home.js";
import { readPromptPointer, setPromptPointer } from "./toml.js";

export const CATALOG_REFRESH_MS = 24 * 60 * 60 * 1000;
const KEY = "model_catalog_json";
const SEMVER = /^\d+\.\d+\.\d+$/u;
type JsonRecord = Record<string, unknown>;
type Receipt = { schema: 1; active: boolean; previousPointer: string | null; refreshedAt: number; sha256: string; sourceSha256: string; modelCount: number };
export type CatalogFetchOptions = {
  /** Bare Codex model slugs configured for this agent (e.g. `gpt-6.3-astra`) that must exist in the catalog. */
  requiredModels?: string[];
  /** Effective `openai_base_url` passed via Codex appServer CLI args (`-c openai_base_url=...`). */
  appServerOpenAiBaseUrl?: string;
  /** Effective `model_provider` passed via Codex appServer CLI args (`-c model_provider=...`). */
  appServerModelProvider?: string;
  /** Codex CLI semver inferred from the configured `appServer.command` binary path. */
  clientVersion?: string;
};
function record(value: unknown): value is JsonRecord { return value !== null && typeof value === "object" && !Array.isArray(value); }
async function files(agentDir: string) {
  const home = agentCodexHome(agentDir);
  return { config: join(await recordedCodexHome(agentDir), "config.toml"), catalog: join(home, "unblock-codex-models.json"), receipt: join(home, ".unblock-codex-catalog.json") };
}

function compareSemver(a: string, b: string) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function selectClientVersion(hint: string | undefined, cached: unknown) {
  const validHint = typeof hint === "string" && SEMVER.test(hint) ? hint : undefined;
  const validCached = record(cached) && typeof cached.client_version === "string" && SEMVER.test(cached.client_version) ? cached.client_version : undefined;
  if (validHint && validCached) return compareSemver(validHint, validCached) >= 0 ? validHint : validCached;
  if (validHint) return validHint;
  if (validCached) return validCached;
  throw new Error("Managed Codex client version missing from its model cache");
}

function parseAppServerConfigOverride(entry: string): { key: "openai_base_url" | "model_provider"; value: string } | undefined {
  const trimmed = entry.trim();
  if (!/^(?:openai_base_url|model_provider)\s*=/u.test(trimmed)) return undefined;
  try {
    const parsed = getStaticTOMLValue(parseTOML(trimmed));
    if (record(parsed)) {
      if (typeof parsed.openai_base_url === "string" && parsed.openai_base_url.trim()) {
        return { key: "openai_base_url", value: parsed.openai_base_url.trim() };
      }
      if (typeof parsed.model_provider === "string" && parsed.model_provider.trim()) {
        return { key: "model_provider", value: parsed.model_provider.trim() };
      }
    }
  } catch {
    const eq = trimmed.indexOf("=");
    const key = trimmed.slice(0, eq).trim();
    const raw = trimmed.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/u, "$2").trim();
    if ((key === "openai_base_url" || key === "model_provider") && raw) return { key, value: raw };
  }
  return undefined;
}

/** Extract provider/base-URL overrides and Codex CLI version hints from openclaw.json `appServer` settings. */
export function extractCodexAppServerHints(openclawConfig: unknown): Omit<CatalogFetchOptions, "requiredModels"> {
  const plugins = record(openclawConfig) && record(openclawConfig.plugins) ? openclawConfig.plugins : undefined;
  const entries = plugins && record(plugins.entries) ? plugins.entries : undefined;
  const codex = entries && record(entries.codex) ? entries.codex : undefined;
  const cfg = codex && record(codex.config) ? codex.config : undefined;
  const appServer = cfg && record(cfg.appServer) ? cfg.appServer : undefined;
  if (!appServer) return {};
  const hints: Omit<CatalogFetchOptions, "requiredModels"> = {};
  if (typeof appServer.command === "string") {
    const versionMatch = /(?:^|[/\\])codex-(\d+\.\d+\.\d+)(?:[/\\]|$)/u.exec(appServer.command);
    if (versionMatch?.[1]) hints.clientVersion = versionMatch[1];
  }
  if (Array.isArray(appServer.args)) {
    for (let i = 0; i < appServer.args.length; i++) {
      const arg = appServer.args[i];
      if (typeof arg !== "string") continue;
      let assignment: string | undefined;
      if ((arg === "-c" || arg === "--config") && typeof appServer.args[i + 1] === "string") {
        assignment = appServer.args[++i] as string;
      } else if (arg.startsWith("--config=")) {
        assignment = arg.slice("--config=".length);
      } else if (arg.startsWith("-c") && arg.length > 2) {
        assignment = arg.slice(2);
      }
      if (!assignment) continue;
      const parsed = parseAppServerConfigOverride(assignment);
      if (parsed?.key === "openai_base_url") hints.appServerOpenAiBaseUrl = parsed.value;
      if (parsed?.key === "model_provider") hints.appServerModelProvider = parsed.value;
    }
  }
  return hints;
}

function parseReceipt(source: string | null): Receipt | null {
  if (source === null) return null;
  const value: unknown = JSON.parse(source);
  if (!record(value) || value.schema !== 1 || typeof value.active !== "boolean" ||
      (value.previousPointer !== null && typeof value.previousPointer !== "string") ||
      typeof value.refreshedAt !== "number" || !Number.isFinite(value.refreshedAt) ||
      typeof value.sha256 !== "string" || typeof value.sourceSha256 !== "string" || typeof value.modelCount !== "number") {
    throw new Error("Invalid catalog receipt");
  }
  return { schema: 1, active: value.active, previousPointer: value.previousPointer, refreshedAt: value.refreshedAt,
    sha256: value.sha256, sourceSha256: value.sourceSha256, modelCount: value.modelCount };
}

export function patchCatalog(value: unknown) {
  if (!record(value) || !Array.isArray(value.models) || value.models.length === 0) throw new Error("Upstream response is not a full Codex model catalog");
  const seen = new Set<string>();
  const models = value.models.map((model: unknown) => {
    if (!record(model) || typeof model.slug !== "string" || !model.slug || seen.has(model.slug) ||
        !Array.isArray(model.supported_reasoning_levels)) {
      throw new Error("Invalid or duplicate Codex model metadata");
    }
    const slug = model.slug;
    seen.add(slug);
    const messages = model.model_messages ?? {};
    if (!record(messages)) throw new Error("Invalid model_messages");
    if (typeof model.base_instructions !== "string" && typeof messages.instructions_template !== "string") {
      throw new Error("Invalid or duplicate Codex model metadata");
    }
    const multi = messages.multi_agent ?? {};
    if (!record(multi)) throw new Error("Invalid multi_agent metadata");
    const mode = multi.mode ?? {};
    if (!record(mode)) throw new Error("Invalid multi_agent mode metadata");
    const role = multi.role ?? {};
    const collaboration = messages.collaboration_modes ?? {};
    const permissions = messages.permissions ?? {};
    const approvals = messages.approvals ?? {};
    if (![role, collaboration, permissions, approvals].every(record)) throw new Error("Invalid model message metadata");
    return { ...model, slug, model_messages: { ...messages,
      collaboration_modes: { ...collaboration, default: "" },
      multi_agent: { ...multi, mode: { ...mode, explicit: "" }, role: { ...role,
        root: "You are `/root`, the primary agent.",
        subagent: "You are a child agent. Report only to your parent; your final response is delivered to your parent. Do not call send_message_to_user_async, request_user_input_async, or user-facing messaging tools unless your assignment explicitly names a delivery destination. Your task address identifies you.",
      } },
      permissions: { ...permissions, danger_full_access: "Native execution: filesystem unrestricted; network {{ network_access }}." },
      approvals: { ...approvals, never: "Approval escalation unavailable; omit sandbox_permissions." },
    } };
  });
  return { ...value, models };
}

function cachedCatalogIfFresh(cached: unknown, hintVersion: string | undefined) {
  if (!record(cached) || !Array.isArray(cached.models) || cached.models.length === 0) return undefined;
  if (typeof hintVersion === "string" && SEMVER.test(hintVersion)) {
    const cachedVersion = typeof cached.client_version === "string" && SEMVER.test(cached.client_version) ? cached.client_version : undefined;
    if (!cachedVersion || compareSemver(cachedVersion, hintVersion) < 0) return undefined;
  }
  return cached;
}

/**
 * Fetch the upstream Codex model catalog (never the generated override file):
 * 1. Explicit `[model_providers.<name>]` in config.toml → fetch `<base_url>/models` with its `env_key`.
 * 2. Built-in `openai` provider with `openai_base_url` (in config.toml or appServer CLI args) →
 *    fetch `<openai_base_url>/models` with `OPENAI_API_KEY` when present; otherwise only accept a
 *    populated `models_cache.json` whose `client_version` is at least the configured Codex binary's
 *    version (never a stale cache from an older Codex build).
 * 3. Default/OAuth Codex homes without a custom provider or `openai_base_url` → read Codex's own
 *    populated, current `models_cache.json` so `suppressExplicitDelegationPrompt` works without API-key auth.
 */
export async function fetchUpstreamCatalog(
  agentDir: string,
  configText: string,
  request: typeof fetch = fetch,
  options: CatalogFetchOptions = {},
) {
  let config: unknown;
  try { config = getStaticTOMLValue(parseTOML(configText)); } catch { throw new Error("Invalid Codex TOML"); }
  const cachedRaw = await readOptional(join(await recordedCodexHome(agentDir), "models_cache.json"));
  let cached: unknown = null;
  if (cachedRaw !== null) {
    try { cached = JSON.parse(cachedRaw); } catch { cached = null; }
  }
  const tomlProvider = record(config) && typeof config.model_provider === "string" && config.model_provider.trim()
    ? config.model_provider.trim()
    : undefined;
  const modelProvider = options.appServerModelProvider?.trim() || tomlProvider;
  const providers = record(config) && record(config.model_providers) ? config.model_providers : undefined;
  const namedProvider = modelProvider && providers && record(providers[modelProvider]) ? providers[modelProvider] : undefined;
  const tomlOpenAiBaseUrl = record(config) && typeof config.openai_base_url === "string" && config.openai_base_url.trim()
    ? config.openai_base_url.trim()
    : undefined;
  const openaiBaseUrl = options.appServerOpenAiBaseUrl?.trim() || tomlOpenAiBaseUrl;

  let baseUrl: string | undefined;
  let token: string | undefined;
  if (namedProvider) {
    if (typeof namedProvider.base_url !== "string" || typeof namedProvider.env_key !== "string") {
      throw new Error("Catalog refresh requires a provider base_url and existing env_key credential");
    }
    // Never resolve arbitrary auth commands, copy credentials, or fall back to another endpoint.
    token = process.env[namedProvider.env_key];
    if (!token) throw new Error("Configured catalog provider credential is unavailable in the plugin environment");
    baseUrl = namedProvider.base_url;
  } else if (modelProvider && modelProvider !== "openai") {
    throw new Error("Catalog refresh requires a provider base_url and existing env_key credential");
  } else if (openaiBaseUrl) {
    token = process.env.OPENAI_API_KEY;
    if (!token) {
      const freshCache = options.clientVersion ? cachedCatalogIfFresh(cached, options.clientVersion) : undefined;
      if (freshCache) return freshCache;
      throw new Error("Catalog refresh with openai_base_url requires OPENAI_API_KEY or a current models_cache.json");
    }
    baseUrl = openaiBaseUrl;
  } else {
    const freshCache = cachedCatalogIfFresh(cached, options.clientVersion);
    if (freshCache) return freshCache;
    throw new Error("Catalog refresh requires an explicit Codex provider or a populated models_cache.json");
  }

  const url = new URL(baseUrl.replace(/\/$/u, "") + "/models");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error("Unsupported catalog provider URL");
  const clientVersion = selectClientVersion(options.clientVersion, cached);
  url.searchParams.set("client_version", clientVersion);
  let response: Response;
  try { response = await request(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    redirect: "error", signal: AbortSignal.timeout(15_000) }); }
  catch { throw new Error("Catalog request failed; installed catalog retained"); }
  if (!response.ok || !response.body) throw new Error(`Catalog endpoint returned HTTP ${response.status}`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8 * 1024 * 1024) throw new Error("Catalog response exceeds 8 MiB");
      chunks.push(value);
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as unknown; }
  catch { throw new Error("Catalog endpoint returned invalid JSON"); }
}

export async function catalogStatus(agentDir: string) {
  const path = await files(agentDir);
  const receipt = parseReceipt(await readOptional(path.receipt));
  const text = await readOptional(path.catalog);
  return { enabled: receipt?.active === true, catalogPath: path.catalog, pointerMatches: readPromptPointer(await readOptional(path.config) ?? "", KEY) === path.catalog,
    contentMatches: receipt !== null && text !== null && sha256(text) === receipt.sha256,
    refreshedAt: receipt?.refreshedAt ?? null, nextRefreshAt: receipt ? receipt.refreshedAt + CATALOG_REFRESH_MS : null, modelCount: receipt?.modelCount ?? 0 };
}

export async function refreshCatalog(
  agentDir: string,
  options: CatalogFetchOptions & { automatic?: boolean; now?: number; fetchCatalog?: typeof fetchUpstreamCatalog } = {},
) {
  return withLock({ agentDir, prompt: "" }, async () => {
    const path = await files(agentDir);
    const config = await readOptional(path.config) ?? "";
    const previousReceipt = await readOptional(path.receipt);
    const receipt = parseReceipt(previousReceipt);
    const enrollment = await readEnrollment(agentDir);
    if (!enrollment?.active || !enrollment.runtimes.includes("codex") || (options.automatic && receipt?.active === false)) return { skipped: true, changed: false };
    const pointer = readPromptPointer(config, KEY);
    if (pointer !== null && pointer !== path.catalog) throw new Error("A different model_catalog_json is configured; refusing to replace it");
    const previous = await readOptional(path.catalog);
    if (!receipt && (previous !== null || pointer === path.catalog)) throw new Error("Unowned model catalog exists; recover its receipt first");
    // Deliberate edits to this generated file are overwritten from upstream; never reuse it as source.
    const upstream = await (options.fetchCatalog ?? fetchUpstreamCatalog)(agentDir, config, fetch, options);
    const patched = patchCatalog(upstream);
    if (options.requiredModels?.length) {
      const available = new Set(patched.models.map(model => model.slug));
      if (options.requiredModels.some(slug => !available.has(slug))) {
        throw new Error("Catalog is missing configured Codex models; refusing incomplete catalog");
      }
    }
    const contents = `${JSON.stringify(patched, null, 2)}\n`;
    const next: Receipt = { schema: 1, active: true, previousPointer: receipt?.active ? receipt.previousPointer : pointer,
      refreshedAt: options.now ?? Date.now(), sha256: sha256(contents), sourceSha256: sha256(JSON.stringify(upstream)), modelCount: patched.models.length };
    await replaceFile(path.receipt, previousReceipt, `${JSON.stringify(next, null, 2)}\n`);
    const catalogChanged = await replaceFile(path.catalog, previous, contents);
    const configChanged = await replaceFile(path.config, config, setPromptPointer(config, path.catalog, KEY));
    // The pinned managed Codex reloads catalog contents for fresh sessions. A new
    // config pointer still requires activation; existing conversations are not reset.
    return { changed: catalogChanged || configChanged, catalogChanged, configChanged, modelCount: next.modelCount, refreshedAt: next.refreshedAt, sha256: next.sha256, restartRequired: configChanged, newSessionRequired: catalogChanged || configChanged };
  });
}

export async function restoreCatalog(agentDir: string) {
  return withLock({ agentDir, prompt: "" }, async () => {
    const path = await files(agentDir);
    const source = await readOptional(path.receipt);
    const receipt = parseReceipt(source);
    if (!receipt) return;
    const config = await readOptional(path.config) ?? "";
    const pointer = readPromptPointer(config, KEY);
    if (pointer !== path.catalog && pointer !== receipt.previousPointer) throw new Error("Foreign catalog pointer; refusing restore");
    await replaceFile(path.receipt, source, `${JSON.stringify({ ...receipt, active: false }, null, 2)}\n`);
    await replaceFile(path.config, config, setPromptPointer(config, receipt.previousPointer, KEY));
  });
}

/** Start promptly if overdue, persist successful refresh time, retry failures hourly. */
export function startCatalogRefresh(run: () => Promise<void>, nextAt: number, onError: (error: unknown, retryAt: number) => void) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let pending: Promise<void> | undefined;
  const schedule = (delay: number) => {
    timer = setTimeout(() => {
      pending = (async () => {
        let next = CATALOG_REFRESH_MS;
        try { await run(); } catch (error) { next = 60 * 60 * 1000; onError(error, Date.now() + next); }
        if (!stopped) schedule(next);
      })();
    }, Math.max(0, delay));
    timer.unref();
  };
  schedule(nextAt - Date.now());
  return async () => { stopped = true; clearTimeout(timer); await pending; };
}
