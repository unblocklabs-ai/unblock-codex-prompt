import { execFile } from "node:child_process";
import { lstat, readFile, readdir } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { parse, type FunctionDeclaration } from "acorn";
import { readOptional, sha256 } from "./manager.js";
import { applyPatchedRestore, beginPatch, installPatch, openPatchedFiles, patchedFilesOwnership, patchedFilesStatus, planPatchedRestore, type PatchedFile, type PatchedFileSet, type RestorePlan } from "./patched-files.js";
import { openclawRoot } from "./compiler.js";
import { assertSupportedVersion, MINIMUM_OPENCLAW } from "./compatibility.js";
import { managedTargetSource } from "./managed-target.js";
import { codexBridgeSource } from "./codex-bridge-source.js";

const execFileAsync = promisify(execFile);

const MARKER = "// unblock-codex-prompt bridge v1";
const BUNDLE_NAME = /^(?:thread-(?:lifecycle|requests|policy)|dynamic-tools|attempt-workspace-context|run-attempt|native-skill-isolation)-[\w-]+\.m?js$/u;
const HASH = /^[a-f0-9]{64}$/u;
// Reviewed context producers/carriers, identical in every published @openclaw/codex 2026.10.5-2026.10.9.
const REFRESHABLE_CONTEXT_HASHES = {
  buildDeveloperInstructions: "4b4054cdd5ce65358508182d65e71a4c742b2e9debfa51eb65c5b4e26d1eb0bb",
  buildCodexWorkspaceBootstrapContext: "91bb36eddcf16741957a775af106ab3226ec02dbbe2576b71675ea6db922c0b9",
  renderCodexSkillsInstructions: "b3b53dccaa80cbd80070f69939909ed7947e5503ab128630a42ed6e255c56039",
  prepareCodexAttemptContext: "5e38fc7a339ef241acfce3fa1dfae8d06d7f2c4106ee0e511108e680e262a67a",
  buildCodexParentLocalInstructions: "d68a84359b515949483f5559f3ab4ef6b43f9b5005d5976f5e1559bb9a9f651b",
  buildCodexThreadConfiguration: "e6994e63d7f408b82ea55a9e9c3e1a87967e13c168d6d72a50a4c16466cca093",
  refreshCodexThreadInstructions: "23068afa77e3286acc06885b7440d6a1b44ede4c93a6e322fbbbcd6df8fb8777",
  restoreCodexThreadInstructionsAfterCompaction: "86d6f792175cfbc604f5408016e00b77ed1f7fbefa33b0210d6fbf8d56a2c0a4",
};
// 2026.11.5 moves workspace context, separates personal and shared persona, and
// makes turn/start assembly async. The rest of the reviewed carriers are unchanged.
const SPLIT_PERSONA_CONTEXT_HASHES = {
  ...REFRESHABLE_CONTEXT_HASHES,
  buildDeveloperInstructions: "b394fae4fc72f0414bc7975c95d76a081dc24542fc7220d6c7aab631f008a38f",
  buildCodexWorkspaceBootstrapContext: "4682a0a9242a1564870517eb27d5475ed83834574878575e830c93f8b16bcd99",
  prepareCodexAttemptContext: "73822733885dff785b915694e0482b4d35b79af303592b6ada721dee22f6d5f6",
  buildCodexThreadConfiguration: "f485f775aef22bbc670f2beeb6a6742a9f371736f464cd03fd070812c95aecc2",
  splitCodexExtraSystemPrompt: "3c7c1f37252269c00218f7cbd4c21425a9d81014429dbd6b00f9252b6ea097a0",
};
// 2026.11.12 extracts OpenClaw's generic instructions into resolveCodexOpenClawBaseInstructions
// and placeCodexBaseInstructions, which runs after buildCodexThreadConfiguration in thread/start
// and thread/resume and would otherwise prepend OpenClaw's base into <thread_policy> whenever
// config.toml authors model_instructions_file.
const BASE_PLACEMENT_CONTEXT_HASHES = {
  ...SPLIT_PERSONA_CONTEXT_HASHES,
  buildDeveloperInstructions: "cff5a99457b10ff641b86e755e633eec23589faf7f152b7fae25ea9cd15f70e1",
  buildCodexWorkspaceBootstrapContext: "9a4d4e6fb2f12d300e02cafd280c9b71f7f38d18a1b519416551d9f7cf856897",
  renderCodexSkillsInstructions: "36a5ef969f1978910d741cc8cecbea3f6aa720a9cec320d9a840810b634cb02b",
  prepareCodexAttemptContext: "ef2bccce22612863e95e6cd928b3695927becb25daefcbd84c4e5894a2064360",
  buildCodexThreadConfiguration: "a03018bee49d0aa23a9d2c8cea21fcbf66f93a45e6379fbe0d55989680874603",
  resolveCodexOpenClawBaseInstructions: "159dc3d22aebcc99a19d41d4c992be9d1de295a5e647effc7c43aa2a636df7df",
  placeCodexBaseInstructions: "6bc14dbf1910f21cb09faf27f3a9ddfa720cd38168d9ccbe2c67ab47e581d22b",
};
// 2026.12.5 adds optional sessionProjectGuidance to workspace/refreshable/parent-local context,
// compacts skills catalog when skills_read is present, and updates attempt/handoff carriers.
const SESSION_PROJECT_CONTEXT_HASHES = {
  ...BASE_PLACEMENT_CONTEXT_HASHES,
  buildCodexWorkspaceBootstrapContext: "004ab589b73e5fa694d222ab9e7c6b929abe7fccd51002440e6af74a6b8c97f8",
  renderCodexSkillsInstructions: "fe7053748ed65986f0dfe48a3d60fb08f7c79d7c4184ed73cbdb8a78734d3c63",
  prepareCodexAttemptContext: "027059b46c71b5126220d64c1c794cdb754df1c224eb08117d1e4863c7f38d03",
  buildCodexParentLocalInstructions: "ac921f30a232b3f611f98561039079d0fc9d130c0a31389405d7e6b411771d88",
  refreshCodexThreadInstructions: "18ed2cd3252002fdda5ab816d0e9d56873eb99556a33866b19ab1a4ee57b2bf4",
};
// 2026.12.13 splits personalPersonaInstructions cleanly from sharedPersonaInstructions,
// simplifies buildCodexParentLocalInstructions, propagates model_verbosity in thread config,
// and trims native spawn_agent boilerplate from buildDeveloperInstructions.
const PERSONAL_PERSONA_CONTEXT_HASHES = {
  ...SESSION_PROJECT_CONTEXT_HASHES,
  buildDeveloperInstructions: "6c16bb08a7e6a5feb5f259db34a177a1935ef047debc0651f5214df2bc9235e9",
  buildCodexWorkspaceBootstrapContext: "f8402236308c51b2e90cc9a688b4d5ac1d996dacba5835d422a14db1448a65c1",
  prepareCodexAttemptContext: "70ff8cec187e88b79238f13b44d0ebbe07b3f873746581b2b07ca422c3a8cd28",
  buildCodexParentLocalInstructions: "7e0ff5f41ea6c1cee8b30f90fa9f94a76a8f87628d8183ef2be6fffa51a502e4",
  buildCodexThreadConfiguration: "8b5d3b1ddcb6a55675b20582ef4481c9ef77f305ac4218088122d1b9a5ea7b48",
  refreshCodexThreadInstructions: "ee7eb6fcf3b17a91d78531a8b29aed7526550ecdf50e054fba83750fd1122004",
};
type AdapterLayout = "refreshable" | "splitPersona" | "basePlacement" | "sessionProject" | "personalPersona";
type AdapterFunction = { node: FunctionDeclaration; bundle: number };
/** packageVersion (recorded since 0.4) lets restore tell an updater's replacement from a foreign edit. */
type Receipt = ({ schema: 1; packageDir: string } & PatchedFile) | { schema: 2; packageDir: string; packageVersion?: string; bridgeSha256?: string; files: PatchedFile[] };
function receiptPath(agentDir: string) { return join(agentDir, "codex-home", ".unblock-codex-prompt-adapter.json"); }
function receiptFiles(receipt: Receipt): PatchedFile[] {
  if (receipt.schema === 2) return receipt.files;
  const { path, originalSha256, patchedSha256, previousPatchedSha256 } = receipt;
  return [{ path, originalSha256, patchedSha256, ...previousPatchedSha256 ? { previousPatchedSha256 } : {} }];
}
function backupPath(agentDir: string, path: string, legacy = false) {
  return join(agentDir, "codex-home", legacy ? ".unblock-codex-prompt-adapter-original.js" : ".unblock-codex-prompt-adapter-original-" + basename(path));
}

function parseReceipt(source: string): Receipt {
  const value: unknown = JSON.parse(source);
  if (!value || typeof value !== "object" || !("schema" in value) || (value.schema !== 1 && value.schema !== 2) ||
      !("packageDir" in value) || typeof value.packageDir !== "string" || !isAbsolute(value.packageDir)) throw new Error("Invalid adapter receipt");
  const packageDir = value.packageDir;
  const entries: unknown[] = value.schema === 1 ? [value] : "files" in value && Array.isArray(value.files) ? value.files : [];
  if (!entries.length) throw new Error("Invalid adapter receipt");
  const files = entries.map((entry): PatchedFile => {
    if (!entry || typeof entry !== "object" || !("path" in entry) || typeof entry.path !== "string" ||
        !BUNDLE_NAME.test(basename(entry.path)) ||
        ![join(packageDir, "dist", basename(entry.path)), ...(value.schema === 2 ? [join(packageDir, "dist", ".setup", basename(entry.path))] : [])].includes(entry.path) ||
        (value.schema === 1 && !basename(entry.path).startsWith("thread-lifecycle-")) ||
        !("originalSha256" in entry) || typeof entry.originalSha256 !== "string" || !HASH.test(entry.originalSha256) ||
        !("patchedSha256" in entry) || typeof entry.patchedSha256 !== "string" || !HASH.test(entry.patchedSha256)) throw new Error("Invalid adapter receipt");
    const previous = "previousPatchedSha256" in entry ? entry.previousPatchedSha256 : undefined;
    if (previous !== undefined && (typeof previous !== "string" || !HASH.test(previous))) throw new Error("Invalid adapter receipt");
    return { path: entry.path, originalSha256: entry.originalSha256, patchedSha256: entry.patchedSha256,
      ...(typeof previous === "string" ? { previousPatchedSha256: previous } : {}) };
  });
  if (new Set(files.map(file => basename(file.path))).size !== files.length) throw new Error("Invalid adapter receipt");
  const packageVersion = "packageVersion" in value ? value.packageVersion : undefined;
  if (packageVersion !== undefined && typeof packageVersion !== "string") throw new Error("Invalid adapter receipt");
  const bridgeSha256 = "bridgeSha256" in value ? value.bridgeSha256 : undefined;
  if (bridgeSha256 !== undefined && (typeof bridgeSha256 !== "string" || !HASH.test(bridgeSha256))) throw new Error("Invalid adapter receipt");
  return value.schema === 1
    ? { schema: 1, packageDir, ...files[0]! }
    : { schema: 2, packageDir, ...packageVersion ? { packageVersion } : {}, ...bridgeSha256 ? { bridgeSha256 } : {}, files };
}
export async function readReceipt(agentDir: string) {
  const source = await readOptional(receiptPath(agentDir));
  return source === null ? null : parseReceipt(source);
}

async function packageVersion(packageDir: string) {
  try {
    const pkg: unknown = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
    return pkg && typeof pkg === "object" && "version" in pkg && typeof pkg.version === "string" ? pkg.version : null;
  } catch { return null; }
}

/** This agent's Codex patched-file set: receipt, backups and package identity. */
function codexFiles(agentDir: string): PatchedFileSet {
  return {
    receiptPath: receiptPath(agentDir),
    parseReceipt(source) {
      const receipt = parseReceipt(source);
      // Schema-1 (0.2.0) receipts kept their single backup under a legacy name.
      return { root: receipt.packageDir, ...receipt.schema === 2 && receipt.packageVersion !== undefined ? { version: receipt.packageVersion } : {},
        files: receiptFiles(receipt), backupPath: file => backupPath(agentDir, file.path, receipt.schema === 1) };
    },
    installedVersion: packageVersion,
    backupPath: path => backupPath(agentDir, path),
    messages: {
      installChanged: "Restore the previous adapter before changing Codex installations",
      changed: "Codex adapter changed by another writer; refusing to overwrite",
      missing: "Missing Codex adapter",
      prepareBackupInvalid: "Codex adapter backup invalid; refusing to patch",
      moved: "Codex adapter path changed; restore before changing installations",
      foreignBackup: "Foreign adapter backup",
      concurrent: "Concurrent adapter edit; refusing to overwrite",
      foreignEdit: "Foreign adapter edit; refusing restore",
      backupInvalid: "Adapter backup invalid",
    },
  };
}

export async function codexAdapterOwnership(agentDir: string) {
  return patchedFilesOwnership(codexFiles(agentDir));
}

function bridgePrefix(agentDir: string, agentId: string) {
  return `${MARKER}
import { createRequire as unblockPromptCreateRequire } from "node:module";
// Keep the runtime with the patch; this require resolves only Node built-ins.
let unblockRuntime;
function unblockLoadBridge() {
  return unblockRuntime ??= ((require) => {
${codexBridgeSource}
    return unblockBridge;
  })(unblockPromptCreateRequire(import.meta.url));
}
function unblockNormalizeAdditions(text) { return unblockLoadBridge().normalizeOpenClawAdditions(text); }
function unblockNormalizeTurnContext(context) { return unblockLoadBridge().normalizeOpenClawTurnContext(context); }
// One non-enumerable live-context relay on the attempt params: producers that run first in the
// reviewed attempt order record their host-rendered text, buildDeveloperInstructions reads it.
// The registered symbol works across bundles and realms; copies of params never carry it.
const unblockLiveKey = Symbol.for("unblock-codex-prompt.live-context");
function unblockRelay(params, part, text) {
  Object.defineProperty(params, unblockLiveKey, { value: { ...params[unblockLiveKey], [part]: text }, configurable: true, writable: true, enumerable: false });
}
function unblockBaseInstructions(params, options) {
  if (!unblockManagedTarget(params)) return null;
  const modelId = [options?.model, params.modelId, params.model?.id].find(value => typeof value === "string" && value.trim());
  return unblockLoadBridge().readCodexBaseInstructions(${JSON.stringify(agentDir)}, params.config, params.bootstrapContextMode, modelId);
}
${managedTargetSource({ name: "unblockManagedTarget", agentId, targetChanged: "Frozen bridge target changed; restore and reinstall the adapter" })}function unblockFrozenPolicy(params) {
  if (!unblockManagedTarget(params)) return null;
  return unblockLoadBridge().readFrozenPolicy(${JSON.stringify(agentDir)}, params.config);
}
`;
}

const BRIDGE_WRAPPER_REVISION = 3;

export function currentBridgeSha256() {
  return sha256(`wrapper-v${BRIDGE_WRAPPER_REVISION}\n${bridgePrefix("", "")}`);
}

export function patchAdapterSources(sources: string[], agentDir: string, agentId: string) {
  if (sources.some(source => source.includes(MARKER))) throw new Error("Unsupported Codex adapter shape: already patched");
  const functions = sources.flatMap((source, bundle) =>
    parse(source, { ecmaVersion: "latest", sourceType: "module" }).body
      .filter(node => node.type === "FunctionDeclaration").map(node => ({ node, bundle })));
  const find = (name: string) => {
    const matches = functions.filter(fn => fn.node.id?.name === name);
    if (matches.length !== 1) throw new Error("Unsupported Codex adapter shape: " + name);
    return matches[0]!;
  };
  // Older layouts carry persona in turn-scoped collaboration text that native children never see.
  if (functions.some(fn => fn.node.id?.name === "buildTurnScopedCollaborationInstructions")) {
    throw new Error(`Unsupported Codex context layout; live agent context requires @openclaw/codex >=${MINIMUM_OPENCLAW}`);
  }
  const workspace = find("buildCodexWorkspaceBootstrapContext");
  const workspaceHash = sha256(sources[workspace.bundle]!.slice(workspace.node.start, workspace.node.end));
  const layout: AdapterLayout = workspaceHash === PERSONAL_PERSONA_CONTEXT_HASHES.buildCodexWorkspaceBootstrapContext
    ? "personalPersona"
    : workspaceHash === SESSION_PROJECT_CONTEXT_HASHES.buildCodexWorkspaceBootstrapContext
      ? "sessionProject"
      : workspaceHash === BASE_PLACEMENT_CONTEXT_HASHES.buildCodexWorkspaceBootstrapContext
        ? "basePlacement"
        : workspaceHash === SPLIT_PERSONA_CONTEXT_HASHES.buildCodexWorkspaceBootstrapContext
          ? "splitPersona"
          : "refreshable";
  const prefix = bridgePrefix(agentDir, agentId);
  return patchOperationalAdapter(patchRefreshableAdapter(sources, find, prefix, layout), prefix, layout);
}

function patchRefreshableAdapter(sources: string[], find: (name: string) => AdapterFunction, prefix: string, layout: AdapterLayout) {
  const splitPersona = layout !== "refreshable";
  const personalPersona = layout === "personalPersona";
  const sessionProject = layout === "sessionProject" || personalPersona;
  const basePlacement = layout === "basePlacement" || sessionProject;
  const expectedHashes = personalPersona
    ? PERSONAL_PERSONA_CONTEXT_HASHES
    : sessionProject
      ? SESSION_PROJECT_CONTEXT_HASHES
      : basePlacement
        ? BASE_PLACEMENT_CONTEXT_HASHES
        : splitPersona
          ? SPLIT_PERSONA_CONTEXT_HASHES
          : REFRESHABLE_CONTEXT_HASHES;
  for (const [name, expected] of Object.entries(expectedHashes)) {
    const { node, bundle } = find(name);
    if (sha256(sources[bundle]!.slice(node.start, node.end)) !== expected) {
      throw new Error("Unsupported Codex context assembly: " + name + "; review the changed upstream function before syncing");
    }
  }
  const developer = find("buildDeveloperInstructions");
  const skills = find("renderCodexSkillsInstructions");
  const workspace = find("buildCodexWorkspaceBootstrapContext");
  const thread = find("buildCodexThreadConfiguration");
  const originalThread = sources[thread.bundle]!.slice(thread.node.start, thread.node.end)
    .replace("function buildCodexThreadConfiguration(", "function unblockOriginalThreadConfiguration(");
  // Thread start, resume and fork carry the verified base (policy only for lightweight runs).
  // OpenClaw fingerprints these requests, so a refreshed policy resumes the thread on its next
  // turn with the new base; Codex keeps base instructions out of history and compaction. The
  // model_instructions_file pointer to the same file remains the fallback.
  const threadWrapper = `function buildCodexThreadConfiguration(params, options) {
  const base = ${basePlacement ? "isCodexRingZeroThread(params, options?.hostSystemAgentActive) ? null : " : ""}unblockBaseInstructions(params, options);
  const request = unblockOriginalThreadConfiguration(params, options);
  return base === null ? request : { ...request, baseInstructions: base };
}
`;
  const originalWorkspace = sources[workspace.bundle]!.slice(workspace.node.start, workspace.node.end)
    .replace("async function buildCodexWorkspaceBootstrapContext", "async function unblockOriginalWorkspaceContext");
  const originalSkills = sources[skills.bundle]!.slice(skills.node.start, skills.node.end)
    .replace("function renderCodexSkillsInstructions(", "function unblockOriginalSkillsInstructions(");
  // Live session context, in the host's own rendering, moves from the parent-only and refreshable
  // carriers into the thread developer instructions: rebuilt every turn (a change re-syncs the
  // thread), restored after compaction and inherited by native children. Both producers run on
  // the same attempt params object before buildDeveloperInstructions (reviewed call order in
  // every supported release) and relay their output on it:
  // - skills: OpenClaw's per-session skills catalog with its skills_search/skills_read hints,
  //   exactly as upstream renders it (nothing when upstream renders nothing);
  // - persona: SOUL, IDENTITY and shared USER; on split-persona hosts the personal USER
  //   stays on the original parent-only inference route and is never persisted by the bridge.
  // Memory stays suppressed at its producer; native AGENTS stays live; on 2026.12.5
  // sessionProjectGuidance stays on upstream's refreshable/parent-local route (cleared on lightweight runs).
  const skillsWrapper = `function renderCodexSkillsInstructions(params) {
  const policy = unblockFrozenPolicy(params.attempt);
  if (policy !== null && params.attempt.bootstrapContextMode === "lightweight") return;
  const skills = unblockOriginalSkillsInstructions(params);
  if (policy === null) return skills;
  unblockRelay(params.attempt, "skills", skills);
  return;
}
`;
  const wrapper = `async function buildCodexWorkspaceBootstrapContext(params) {
  const policy = unblockFrozenPolicy(params.params);
  const context = await unblockOriginalWorkspaceContext(params);
  if (policy === null) return context;
  // OpenClaw skips bootstrap files, but can still carry cached workspace instructions.
  if (params.params.bootstrapContextMode === "lightweight") return { ...context,
    threadDeveloperInstructionFiles: [], threadDeveloperInstructions: undefined, promptContext: undefined,
    personaInstructions: undefined, sharedPersonaInstructions: undefined${personalPersona ? ", personalPersonaInstructions: undefined" : ""}, memoryInstructions: undefined${sessionProject ? ", sessionProjectGuidance: undefined" : ""} };
  unblockRelay(params.params, "persona", context.${splitPersona ? "sharedPersonaInstructions" : "personaInstructions"});
  ${personalPersona
    ? "return { ...context, sharedPersonaInstructions: undefined, memoryInstructions: undefined };"
    : `${splitPersona ? `const personal = context.personaFiles?.filter(file => file.personalUser === true) ?? [];
  const personaInstructions = personal.length ? ["## Personal USER.md (current request only)", ...personal.map(file => "### " + file.path + "\\n\\n" + file.content)].join("\\n\\n") : undefined;` : "const personaInstructions = undefined;"}
  return { ...context, personaInstructions, sharedPersonaInstructions: undefined, memoryInstructions: undefined };`}
}
`;
  const additions = splitPersona ? "options.omitConversationTurnContext ? splitCodexExtraSystemPrompt(params).persistent : params.extraSystemPrompt" : "params.extraSystemPrompt";
  const edits = [
    { bundle: developer.bundle, start: developer.node.body.start + 1, end: developer.node.body.start + 1,
      text: `\n\tconst unblockPolicy = unblockFrozenPolicy(params);\n\tif (unblockPolicy !== null) return [unblockPolicy, params[unblockLiveKey]?.skills, params[unblockLiveKey]?.persona, params.gitCoauthorPrompt, unblockNormalizeAdditions(${additions})].filter(section => typeof section === "string" && section.trim()).join("\\n\\n");` },
    { bundle: skills.bundle, start: skills.node.start, end: skills.node.end, text: skillsWrapper + originalSkills },
    { bundle: workspace.bundle, start: workspace.node.start, end: workspace.node.end, text: wrapper + originalWorkspace },
    { bundle: thread.bundle, start: thread.node.start, end: thread.node.end, text: threadWrapper + originalThread },
  ];
  if (splitPersona) {
    const split = find("splitCodexExtraSystemPrompt");
    const originalSplit = sources[split.bundle]!.slice(split.node.start, split.node.end)
      .replace("function splitCodexExtraSystemPrompt(", "function unblockOriginalSplitCodexExtraSystemPrompt(");
    // 2026.11.5+ splits turn-scoped Slack/conversation additions into `.turn`, which upstream
    // re-appends outside buildDeveloperInstructions (and in buildCodexConversationTurnInstructions).
    // Normalize `.turn` at the split boundary so managed runs never bypass context normalization.
    const splitWrapper = `function splitCodexExtraSystemPrompt(params) {
  const split = unblockOriginalSplitCodexExtraSystemPrompt(params);
  if (unblockFrozenPolicy(params) === null) return split;
  const turn = split.turn !== undefined ? unblockNormalizeAdditions(split.turn) : undefined;
  return {
    ...split,
    turn: turn && turn.trim() ? turn : undefined,
  };
}
`;
    edits.push({ bundle: split.bundle, start: split.node.start, end: split.node.end, text: splitWrapper + originalSplit });
  }
  if (basePlacement) {
    const resolveBase = find("resolveCodexOpenClawBaseInstructions");
    const originalResolveBase = sources[resolveBase.bundle]!.slice(resolveBase.node.start, resolveBase.node.end)
      .replace("function resolveCodexOpenClawBaseInstructions(", "function unblockOriginalResolveCodexOpenClawBaseInstructions(");
    const resolveBaseWrapper = `function resolveCodexOpenClawBaseInstructions(params, options) {
  if (unblockFrozenPolicy(params) !== null) return void 0;
  return unblockOriginalResolveCodexOpenClawBaseInstructions(params, options);
}
`;
    const placeBase = find("placeCodexBaseInstructions");
    const originalPlaceBase = sources[placeBase.bundle]!.slice(placeBase.node.start, placeBase.node.end)
      .replace("function placeCodexBaseInstructions(", "function unblockOriginalPlaceCodexBaseInstructions(");
    const placeBaseWrapper = `function placeCodexBaseInstructions(params, options, developerInstructions, ringZero) {
  if (isCodexRingZeroThread(params, options.hostSystemAgentActive)) {
    return unblockOriginalPlaceCodexBaseInstructions(params, options, developerInstructions, ringZero);
  }
  const base = unblockBaseInstructions(params, options);
  if (base === null) return unblockOriginalPlaceCodexBaseInstructions(params, options, developerInstructions, ringZero);
  return {
    baseInstructions: base,
    developerInstructions: renderCodexThreadPolicy(developerInstructions),
  };
}
`;
    edits.push(
      { bundle: resolveBase.bundle, start: resolveBase.node.start, end: resolveBase.node.end, text: resolveBaseWrapper + originalResolveBase },
      { bundle: placeBase.bundle, start: placeBase.node.start, end: placeBase.node.end, text: placeBaseWrapper + originalPlaceBase },
    );
  }
  return sources.map((source, bundle) => {
    const selected = edits.filter(edit => edit.bundle === bundle).sort((a, b) => b.start - a.start);
    for (const edit of selected) source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
    return selected.length ? prefix + source : source;
  });
}

const OPERATIONAL_HASHES = {
  buildTurnStartParams: "166c4d2ca9873f5ced180475487775c2965583aa1ff087e599321fcb408fd053",
  buildCodexTemporalAdditionalContext: "7b546f0ad79ce26d856f8645bfd5b232f1fdfce699dfe2e84c24fe5f61401094",
  resumeExistingCodexThread: "1b8d4038ee162b276095d9f3e1ad771f33c7cd794c47fb5088783dae9e7c1494",
  refreshCodexThreadPolicy: "69d6e9903896c77e71542957dbadddaca5d3cbb4d7cd56b8ff0de2a5ca42b995",
};

function patchOperationalAdapter(sources: string[], prefix: string, layout: AdapterLayout) {
  const splitPersona = layout !== "refreshable";
  const personalPersona = layout === "personalPersona";
  const sessionProject = layout === "sessionProject" || personalPersona;
  const basePlacement = layout === "basePlacement" || sessionProject;
  const functionsByBundle = sources.map(source => parse(source, { ecmaVersion: "latest", sourceType: "module" }).body
    .filter(node => node.type === "FunctionDeclaration"));
  const names = functionsByBundle.flat().map(node => node.id?.name);
  const basePlacementHashes = { ...OPERATIONAL_HASHES,
    buildTurnStartParams: "734558ecc9adf1193ea338a848d032140a36a5a64cc4f8461a988b7c02771e1a",
    resumeExistingCodexThread: "3632b8872027a4aaed62ba1eb8a9f9f45a6b5b72d78e49fddc4dca06d44ec042",
    refreshCodexThreadPolicy: "1d4b982cf47ec9ea6f09a6d90d3fe1b53a43f7d50cb4fcb719911de94dec7ff7",
  };
  const hashes = personalPersona ? { ...basePlacementHashes,
    buildTurnStartParams: "0fb6cb1707115fdaf5fe85c85d1cfbfcc25d8849d3d873df073a4c9ba22ec421",
    buildCodexTemporalAdditionalContext: "d1549f4b30e082b667171f2e9d6ba2b127beb72db6403055e2e3a4aa2b387af8",
    resumeExistingCodexThread: "86358e99818f8b8f3dfd619f75a492f9ed69e96d7d3aa2ba4826eae8a7b73626",
  } : sessionProject ? { ...basePlacementHashes,
    resumeExistingCodexThread: "584dd8afd87c04b1433aa7306bfd85379654557e20cda815e641a83283be8f6c",
  } : basePlacement ? basePlacementHashes : splitPersona ? { ...OPERATIONAL_HASHES,
    buildTurnStartParams: "734558ecc9adf1193ea338a848d032140a36a5a64cc4f8461a988b7c02771e1a",
    resumeExistingCodexThread: "659dddc25b0aa3e1f3929d663879b421f6803c1bb66e9ba2f91f9d0a2dd85a61",
  } : OPERATIONAL_HASHES;
  const required = Object.keys(hashes);
  if ((splitPersona || required.some(name => names.includes(name))) && required.some(name => names.filter(found => found === name).length !== 1)) {
    throw new Error("Unsupported Codex operational context: missing or duplicate carrier; review before syncing");
  }
  return sources.map((source, bundle) => {
    const functions = functionsByBundle[bundle]!;
    const edits = [];
    for (const [name, hash] of Object.entries(hashes)) {
      const matches = functions.filter(node => node.id?.name === name);
      if (!matches.length) continue; // Older carriers have no per-turn additional context.
      const node = matches[0]!;
      const original = source.slice(node.start, node.end);
      if (matches.length !== 1 || sha256(original) !== hash) throw new Error("Unsupported Codex operational context: " + name + "; review before syncing");
      // The newer host's handoff already distinguishes generic policy from independent and
      // parent-local instructions, and retains its own configuration/ownership checks.
      if (splitPersona && (name === "resumeExistingCodexThread" || name === "refreshCodexThreadPolicy")) continue;
      let replacement: string;
      if (name === "resumeExistingCodexThread") {
        replacement = original.replace("await refreshCodexThreadPolicy({", "await refreshCodexThreadPolicy({\n\t\t\tunblockManaged: unblockFrozenPolicy(params.params) !== null,");
      } else if (name === "refreshCodexThreadPolicy") {
        replacement = original.replace("{\n", '{\n\tif (params.unblockManaged) {\n\t\tawait injectCodexThreadDeveloperHandoff(params, "Follow the OpenClaw developer instructions below in place of any earlier OpenClaw developer instructions in this conversation.\\n\\n" + params.developerInstructions);\n\t\treturn;\n\t}\n');
      } else {
        const originalName = "unblockOriginal" + name;
        const value = name === "buildTurnStartParams" ? "result.additionalContext" : "result";
        const normalized = name === "buildTurnStartParams" ? "{ ...result, additionalContext: unblockNormalizeTurnContext(result.additionalContext) }" : "unblockNormalizeTurnContext(result)";
        replacement = `${node.async ? "async " : ""}function ${name}(params, options) {\n  const managed = unblockFrozenPolicy(params) !== null;\n  const result = ${node.async ? "await " : ""}${originalName}(params, options);\n  return managed && ${value} ? ${normalized} : result;\n}\n` + original.replace(`function ${name}(`, `function ${originalName}(`);
      }
      edits.push({ start: node.start, end: node.end, text: replacement });
    }
    for (const edit of edits.sort((a, b) => b.start - a.start)) source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
    return edits.length && !source.includes(MARKER) ? prefix + source : source;
  });
}

/** Parse `openclaw plugins inspect codex --json` output for a trusted official @openclaw/codex rootDir. */
export function parseInspectedCodexPluginDir(stdout: string): string | undefined {
  const tryParse = (text: string): string | undefined => {
    try {
      const parsed: unknown = JSON.parse(text);
      const plugin = parsed && typeof parsed === "object" && "plugin" in parsed ? parsed.plugin : undefined;
      if (!plugin || typeof plugin !== "object") return undefined;
      const record = plugin as Record<string, unknown>;
      if (record.packageName === "@openclaw/codex" && record.trustedOfficialInstall === true &&
          typeof record.rootDir === "string" && isAbsolute(record.rootDir)) {
        return resolve(record.rootDir);
      }
    } catch { /* ignore non-JSON slice */ }
    return undefined;
  };
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{")) {
    const direct = tryParse(trimmed);
    if (direct) return direct;
  }
  // Scan balanced JSON objects in case plugins emit leading or trailing log lines on stdout.
  for (let start = stdout.indexOf("{"); start !== -1; start = stdout.indexOf("{", start + 1)) {
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < stdout.length; i++) {
      const ch = stdout[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          const hit = tryParse(stdout.slice(start, i + 1));
          if (hit) return hit;
          break;
        }
      }
    }
  }
  return undefined;
}

/** Auto-discover the active official @openclaw/codex package directory from the running OpenClaw CLI. */
export async function discoverCodexPluginDir(): Promise<string | undefined> {
  const cli = join(await openclawRoot(), "openclaw.mjs");
  const { stdout } = await execFileAsync(process.execPath, [cli, "plugins", "inspect", "codex", "--json"], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseInspectedCodexPluginDir(stdout);
}

export async function prepareAdapter(agentDir: string, agentId: string, suppliedDir: string | undefined, discover?: () => Promise<string | undefined>) {
  await openclawRoot();
  const set = codexFiles(agentDir);
  const opened = await openPatchedFiles(set);
  // Explicit --codex-plugin-dir always wins. Otherwise, when discovery is available, query the
  // active @openclaw/codex install so upgrades that keep old generation directories on disk never
  // silently re-patch an inactive install; fall back to a readable recorded root if discovery fails.
  let packageDir: string | undefined;
  let discoverFailure: string | undefined;
  if (suppliedDir) {
    packageDir = resolve(suppliedDir);
  } else {
    if (discover) {
      try {
        const discovered = await discover();
        if (discovered) packageDir = resolve(discovered);
        else discoverFailure = "openclaw plugins inspect codex --json did not return a trusted official @openclaw/codex rootDir";
      } catch (error) {
        discoverFailure = error instanceof Error ? error.message : String(error);
      }
    }
    if (!packageDir && opened.recorded?.root && await readOptional(join(opened.recorded.root, "package.json")) !== null) {
      packageDir = opened.recorded.root;
    }
  }
  if (!packageDir) {
    const detail = discoverFailure ? ` (auto-discovery failed: ${discoverFailure})` : "";
    throw new Error(opened.recorded
      ? `Recorded @openclaw/codex directory is missing${detail}; pass --codex-plugin-dir from openclaw plugins inspect codex --json`
      : `First frozen sync requires --codex-plugin-dir from openclaw plugins inspect codex --json${detail}`);
  }
  const patch = await beginPatch(set, opened, packageDir);
  const pkg: unknown = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
  if (!pkg || typeof pkg !== "object" || !("name" in pkg) || pkg.name !== "@openclaw/codex") throw new Error("Expected the official @openclaw/codex package");
  assertSupportedVersion("version" in pkg ? pkg.version : undefined, "@openclaw/codex");
  const version = String((pkg as Record<string, unknown>).version);
  const dist = join(packageDir, "dist");
  if (!(await lstat(dist)).isDirectory()) throw new Error("Unsupported Codex bundle layout");
  const entries = await readdir(dist, { withFileTypes: true });
  const setup = entries.find(entry => entry.name === ".setup");
  if (setup && !setup.isDirectory()) throw new Error("Unsupported Codex bundle layout");
  const paths = entries.filter(entry => BUNDLE_NAME.test(entry.name)).map(entry => join(dist, entry.name));
  if (setup) paths.push(...(await readdir(join(dist, ".setup"))).filter(name => BUNDLE_NAME.test(name)).map(name => join(dist, ".setup", name)));
  paths.sort();
  if (!paths.length) throw new Error("Unsupported Codex bundle layout");
  const originals = await Promise.all(paths.map(patch.read));
  const patches = patchAdapterSources(originals, agentDir, agentId);
  const { files, entries: receiptEntries, previousReceipt, staleBackups } =
    patch.finish(new Map(paths.flatMap((path, index) => patches[index] === originals[index] ? [] : [[path, patches[index]!] as const])));
  const receipt = { schema: 2 as const, packageDir, packageVersion: version, bridgeSha256: currentBridgeSha256(), files: receiptEntries };
  return { files, receipt, previousReceipt, staleBackups };
}

export async function installAdapter(agentDir: string, plan: Awaited<ReturnType<typeof prepareAdapter>>) {
  return installPatch(codexFiles(agentDir), plan, JSON.stringify(plan.receipt, null, 2) + "\n");
}

export async function adapterStatus(agentDir: string) {
  const status = await patchedFilesStatus(codexFiles(agentDir));
  if (!status) return { installed: false, state: "absent" as const };
  const receipt = await readReceipt(agentDir);
  const bridgeSha256 = receipt?.schema === 2 ? receipt.bridgeSha256 : undefined;
  const bridgeCurrent = bridgeSha256 === currentBridgeSha256();
  const staleBridge = status.installed && !bridgeCurrent;
  return { installed: status.installed, state: status.state, path: status.paths[0]!, paths: status.paths, packageDir: status.recorded.root,
    ...status.recorded.version ? { packageVersion: status.recorded.version } : {},
    ...bridgeSha256 ? { bridgeSha256 } : {}, bridgeCurrent, ...staleBridge ? { requiresSync: true } : {}, minimumVersion: MINIMUM_OPENCLAW };
}

/** Validates every recorded file before any write; empty unless this adapter's bytes are installed. */
export async function planAdapterRestore(agentDir: string) {
  return planPatchedRestore(codexFiles(agentDir));
}

export async function applyAdapterRestore(plan: RestorePlan) {
  return applyPatchedRestore(plan);
}
