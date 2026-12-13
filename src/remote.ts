import { validatePromptUrl } from "./config.js";
import { sha256, WORKER_RUNTIME_HINT } from "./manager.js";

const MAX_BYTES = 256 * 1024;

export { WORKER_RUNTIME_HINT };

export type RemoteRuntime = "claude" | "codex-gpt-6.2" | "codex-gpt-6.3" | "openclaw";

/**
 * Explicit sync and daily shared-prompt refresh validate before changing local state.
 * Without `runtime` the configured URL is fetched exactly as written (the standard Codex artifact,
 * which every Worker version serves). Passing `runtime` (`claude`, `codex-gpt-6.2`, `codex-gpt-6.3`,
 * or `openclaw`) adds the parameter with the URL API, keeping `channel` and any other parameters,
 * and requires the Worker to confirm it in X-Prompt-Runtime.
 */
export async function fetchPrompt(url: string, request: typeof fetch = fetch, options: { runtime?: RemoteRuntime } = {}) {
  const target = validatePromptUrl(url);
  const pinnedRuntimes = target.searchParams.getAll("runtime");
  if (pinnedRuntimes.length > 1 || (pinnedRuntimes.length === 1 && pinnedRuntimes[0] !== "codex")) {
    throw new Error("promptUrl must not pin a non-default runtime parameter; the plugin selects runtime per model and harness");
  }
  if (options.runtime) target.searchParams.set("runtime", options.runtime);
  const response = await request(target, {
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(10_000),
    headers: { Accept: "text/plain", "Cache-Control": "no-cache" },
  });
  // Workers before runtime support reject the unknown parameter with 400.
  if (!response.ok && response.status === 400 && options.runtime) throw new Error(`Prompt endpoint returned HTTP 400 for runtime=${options.runtime}; ${WORKER_RUNTIME_HINT}`);
  if (!response.ok) throw new Error(`Prompt endpoint returned HTTP ${response.status}; existing snapshot retained`);
  if (options.runtime && response.headers.get("x-prompt-runtime") !== options.runtime) {
    throw new Error(`Prompt endpoint did not confirm runtime=${options.runtime}; ${WORKER_RUNTIME_HINT}`);
  }
  const type = response.headers.get("content-type")?.split(";")[0]?.trim();
  if (type !== "text/plain" || !response.body) throw new Error("Prompt endpoint must return plain text");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error("Prompt exceeds 256 KiB limit");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  const prompt = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  if (!prompt.trim() || prompt.includes("\0")) throw new Error("Prompt is empty or contains NUL bytes");
  const revision = sha256(prompt);
  if (response.headers.get("x-prompt-revision") !== revision) throw new Error("Prompt revision does not match response body");
  return { prompt, source: { url: options.runtime ? target.href : url, revision } };
}

/** Per-runtime fetchers for one configured promptUrl; standard Codex never sends `runtime`. */
export function policyFetchers(url: string, request?: typeof fetch) {
  return {
    codex: () => fetchPrompt(url, request),
    codexGpt62: () => fetchPrompt(url, request, { runtime: "codex-gpt-6.2" }),
    codexGpt63: () => fetchPrompt(url, request, { runtime: "codex-gpt-6.3" }),
    claude: () => fetchPrompt(url, request, { runtime: "claude" }),
    openclaw: () => fetchPrompt(url, request, { runtime: "openclaw" }),
  };
}
