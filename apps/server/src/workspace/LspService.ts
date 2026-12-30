// oxlint-disable effecttsgo/node-builtin-import -- LSP child process stdio framing, file URI conversion, and executable lookup require Node builtins
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as NodeURL from "node:url";

import {
  detectLspLanguage,
  type LspHoverResult,
  type LspLanguageFamily,
  type LspLocation,
  type LspLocationsResult,
  type LspOperation,
  type LspPositionInput,
} from "@t3tools/contracts/lsp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  type ResolvedSpawnCommand,
  resolveCommandPath,
  resolveSpawnCommand,
} from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";

interface RawLocation {
  readonly absolutePath: string;
  readonly line: number; // 1-based
  readonly character: number; // 0-based
  readonly preview?: string;
}

type SafeReadFile = (targetPath: string) => Promise<string | null>;

interface CodeIntelSession {
  readonly hover: (
    absolutePath: string,
    languageId: string,
    line: number,
    character: number,
    readFile: SafeReadFile,
    contents: string | undefined,
    signal: AbortSignal,
  ) => Promise<LspHoverResult>;
  readonly definition: (
    absolutePath: string,
    languageId: string,
    line: number,
    character: number,
    readFile: SafeReadFile,
    contents: string | undefined,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<RawLocation>>;
  readonly references: (
    absolutePath: string,
    languageId: string,
    line: number,
    character: number,
    readFile: SafeReadFile,
    contents: string | undefined,
    signal: AbortSignal,
  ) => Promise<ReadonlyArray<RawLocation>>;
  readonly isAlive: () => boolean;
  readonly dispose: () => void;
}

type StdioChildProcess = NodeChildProcess.ChildProcessByStdio<
  NodeStream.Writable,
  NodeStream.Readable,
  null
>;

const IDLE_TTL_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_LOCATIONS = 100;
const MAX_PREVIEW_CHARS = 200;
const PREVIEW_READ_CONCURRENCY = 8;
const MAX_OPEN_DOCS = 64;
const MAX_HEADER_BYTES = 16 * 1024;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export class LspServiceError extends Schema.TaggedError<LspServiceError>()("LspServiceError", {
  operation: Schema.Literals(["hover", "definition", "references"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Language server ${this.operation} request failed.`;
  }
}

export class LspService extends Context.Service<
  LspService,
  {
    readonly hover: (input: LspPositionInput) => Effect.Effect<LspHoverResult, LspServiceError>;
    readonly definition: (
      input: LspPositionInput,
    ) => Effect.Effect<LspLocationsResult, LspServiceError>;
    readonly references: (
      input: LspPositionInput,
    ) => Effect.Effect<LspLocationsResult, LspServiceError>;
  }
>()("t3/workspace/LspService") {}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findUp(startDir: string, relativePath: string, maxLevels = 6): string | null {
  let current = NodePath.resolve(startDir);
  for (let i = 0; i <= maxLevels; i += 1) {
    const candidate = NodePath.join(current, relativePath);
    if (NodeFS.existsSync(candidate)) return candidate;
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

type ServerLaunch =
  | { readonly protocol: "lsp"; readonly spawn: ResolvedSpawnCommand }
  | { readonly protocol: "tsserver"; readonly spawn: ResolvedSpawnCommand };

interface BinaryCandidate {
  readonly bin: string;
  readonly args: ReadonlyArray<string>;
}

const BUILTIN_GLOBAL_LSP_CANDIDATES: Readonly<
  Record<
    Exclude<LspLanguageFamily, "typescript" | "dart" | "python">,
    ReadonlyArray<BinaryCandidate>
  >
> = {
  rust: [{ bin: "rust-analyzer", args: [] }],
  go: [{ bin: "gopls", args: [] }],
  swift: [{ bin: "sourcekit-lsp", args: [] }],
  clang: [{ bin: "clangd", args: [] }],
  kotlin: [{ bin: "kotlin-language-server", args: [] }],
  java: [{ bin: "jdtls", args: [] }],
  zig: [{ bin: "zls", args: [] }],
  ruby: [
    { bin: "ruby-lsp", args: [] },
    { bin: "solargraph", args: ["stdio"] },
  ],
  csharp: [
    { bin: "csharp-ls", args: [] },
    { bin: "omnisharp", args: ["--languageserver"] },
  ],
  php: [
    { bin: "intelephense", args: ["--stdio"] },
    { bin: "phpactor", args: ["language-server"] },
  ],
  lua: [{ bin: "lua-language-server", args: [] }],
  shell: [{ bin: "bash-language-server", args: ["start"] }],
  svelte: [{ bin: "svelteserver", args: ["--stdio"] }],
  vue: [{ bin: "vue-language-server", args: ["--stdio"] }],
  astro: [{ bin: "astro-ls", args: ["--stdio"] }],
};

const PYTHON_LSP_CANDIDATES: ReadonlyArray<BinaryCandidate> = [
  { bin: "basedpyright-langserver", args: ["--stdio"] },
  { bin: "pyright-langserver", args: ["--stdio"] },
  { bin: "pylsp", args: [] },
  { bin: "jedi-language-server", args: [] },
];

const resolveServerLaunch = Effect.fnUntraced(function* (cwd: string, family: LspLanguageFamily) {
  const platform = yield* HostProcess.Platform;
  const binSuffix = platform === "win32" ? ".cmd" : "";
  const makeLaunch = (protocol: "lsp" | "tsserver", command: string, args: ReadonlyArray<string>) =>
    resolveSpawnCommand(command, args).pipe(
      Effect.map((spawn): ServerLaunch => ({ protocol, spawn })),
    );

  if (family === "dart") {
    const dartExecutable = platform === "win32" ? "dart.bat" : "dart";
    const fvmDart = findUp(cwd, NodePath.join(".fvm", "flutter_sdk", "bin", dartExecutable));
    if (fvmDart && isExecutableFile(fvmDart, platform)) {
      return yield* makeLaunch("lsp", fvmDart, ["language-server", "--protocol=lsp"]);
    }
    const hasFvmConfig =
      findUp(cwd, ".fvmrc") !== null ||
      findUp(cwd, NodePath.join(".fvm", "fvm_config.json")) !== null;
    if (hasFvmConfig) {
      const fvmBin = yield* resolveCommandPath("fvm");
      if (fvmBin) {
        return yield* makeLaunch("lsp", fvmBin, ["dart", "language-server", "--protocol=lsp"]);
      }
    }
    const pathDart = yield* resolveCommandPath("dart");
    const fallbackDart = NodePath.join(NodeOS.homedir(), "fvm", "default", "bin", dartExecutable);
    const dartBin = pathDart ?? (isExecutableFile(fallbackDart, platform) ? fallbackDart : null);
    if (dartBin) {
      return yield* makeLaunch("lsp", dartBin, ["language-server", "--protocol=lsp"]);
    }
    return null;
  }

  if (family === "typescript") {
    const localLspCandidates: ReadonlyArray<BinaryCandidate> = [
      { bin: `tsgo${binSuffix}`, args: ["--lsp", "--stdio"] },
      { bin: `effect-tsgo${binSuffix}`, args: ["tsc", "--lsp", "--stdio"] },
      { bin: `vtsls${binSuffix}`, args: ["--stdio"] },
      { bin: `typescript-language-server${binSuffix}`, args: ["--stdio"] },
    ];
    for (const candidate of localLspCandidates) {
      const found = findUp(cwd, NodePath.join("node_modules", ".bin", candidate.bin));
      if (found && isExecutableFile(found, platform)) {
        return yield* makeLaunch("lsp", found, candidate.args);
      }
    }

    const globalLspCandidates: ReadonlyArray<BinaryCandidate> = [
      { bin: "vtsls", args: ["--stdio"] },
      { bin: "typescript-language-server", args: ["--stdio"] },
      { bin: "tsgo", args: ["--lsp", "--stdio"] },
    ];
    for (const candidate of globalLspCandidates) {
      const found = yield* resolveCommandPath(candidate.bin);
      if (found) {
        return yield* makeLaunch("lsp", found, candidate.args);
      }
    }

    const localTsServerJs = findUp(
      cwd,
      NodePath.join("node_modules", "typescript", "lib", "tsserver.js"),
    );
    if (localTsServerJs && isRegularFile(localTsServerJs)) {
      return yield* makeLaunch("tsserver", process.execPath, [localTsServerJs]);
    }
    const localTsServerBin = findUp(
      cwd,
      NodePath.join("node_modules", ".bin", `tsserver${binSuffix}`),
    );
    if (localTsServerBin && isExecutableFile(localTsServerBin, platform)) {
      return yield* makeLaunch("tsserver", localTsServerBin, []);
    }
    const globalTsServer = yield* resolveCommandPath("tsserver");
    if (globalTsServer) {
      return yield* makeLaunch("tsserver", globalTsServer, []);
    }
    return null;
  }

  if (family === "python") {
    const venvBinDir = platform === "win32" ? "Scripts" : "bin";
    const pySuffix = platform === "win32" ? ".exe" : "";
    for (const venvDir of [".venv", "venv"]) {
      for (const candidate of PYTHON_LSP_CANDIDATES) {
        const found = findUp(
          cwd,
          NodePath.join(venvDir, venvBinDir, `${candidate.bin}${pySuffix}`),
        );
        if (found && isExecutableFile(found, platform)) {
          return yield* makeLaunch("lsp", found, candidate.args);
        }
      }
    }
    for (const candidate of PYTHON_LSP_CANDIDATES) {
      const found = yield* resolveCommandPath(candidate.bin);
      if (found) {
        return yield* makeLaunch("lsp", found, candidate.args);
      }
    }
    return null;
  }

  const candidates = BUILTIN_GLOBAL_LSP_CANDIDATES[family];
  if (family === "svelte" || family === "vue" || family === "astro") {
    for (const candidate of candidates) {
      const found = findUp(
        cwd,
        NodePath.join("node_modules", ".bin", `${candidate.bin}${binSuffix}`),
      );
      if (found && isExecutableFile(found, platform)) {
        return yield* makeLaunch("lsp", found, candidate.args);
      }
    }
  }
  for (const candidate of candidates) {
    const found = yield* resolveCommandPath(candidate.bin);
    if (found) {
      return yield* makeLaunch("lsp", found, candidate.args);
    }
  }
  if (family === "swift" && platform === "darwin") {
    const xcrun = yield* resolveCommandPath("xcrun");
    if (xcrun) {
      return yield* makeLaunch("lsp", xcrun, ["sourcekit-lsp"]);
    }
  }
  return null;
});

class ContentLengthFramer {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private expectedLength: number | null = null;

  push(chunk: Buffer, onMessage: (message: unknown) => void): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.expectedLength === null) {
        const headerEnd = this.buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          if (this.buffer.length > MAX_HEADER_BYTES) {
            this.buffer = Buffer.alloc(0);
          }
          return;
        }
        const header = this.buffer.subarray(0, headerEnd).toString("ascii");
        const match = /content-length:\s*(\d+)/i.exec(header);
        this.buffer = this.buffer.subarray(headerEnd + 4);
        if (!match) continue;
        const length = Number(match[1]);
        if (!Number.isSafeInteger(length) || length < 0 || length > MAX_FRAME_BYTES) {
          this.buffer = Buffer.alloc(0);
          return;
        }
        this.expectedLength = length;
      }
      if (this.buffer.length < this.expectedLength) return;
      const body = this.buffer.subarray(0, this.expectedLength).toString("utf8");
      this.buffer = this.buffer.subarray(this.expectedLength);
      this.expectedLength = null;
      try {
        onMessage(JSON.parse(body));
      } catch {
        // Ignore malformed frames from noisy language servers.
      }
    }
  }
}

function formatHoverContents(contents: unknown): string | null {
  if (!contents) return null;
  if (typeof contents === "string") {
    const trimmed = contents.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (Array.isArray(contents)) {
    const parts = contents
      .map((item) => formatHoverContents(item))
      .filter((item): item is string => item !== null);
    return parts.length > 0 ? parts.join("\n\n---\n\n") : null;
  }
  if (typeof contents === "object") {
    const record = contents as Record<string, unknown>;
    if (typeof record.value === "string") {
      const value = record.value.trim();
      if (value.length === 0) return null;
      if (typeof record.language === "string") {
        return `\`\`\`${record.language}\n${value}\n\`\`\``;
      }
      return value;
    }
  }
  return null;
}

function parseLspStartPosition(
  raw: unknown,
): { readonly line: number; readonly character: number } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const start = (raw as Record<string, unknown>).start as Record<string, unknown> | undefined;
  if (!start || typeof start.line !== "number" || typeof start.character !== "number") {
    return undefined;
  }
  return {
    line: Math.max(0, start.line),
    character: Math.max(0, start.character),
  };
}

function parseLspLocations(raw: unknown): ReadonlyArray<RawLocation> {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const results: RawLocation[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const uri =
      typeof record.uri === "string"
        ? record.uri
        : typeof record.targetUri === "string"
          ? record.targetUri
          : null;
    const start = parseLspStartPosition(
      record.range ?? record.targetSelectionRange ?? record.targetRange,
    );
    if (!uri || !start || !uri.startsWith("file://")) continue;
    try {
      results.push({
        absolutePath: NodeURL.fileURLToPath(uri),
        line: start.line + 1,
        character: start.character,
      });
    } catch {
      // Skip invalid file URIs.
    }
  }
  return results;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly cleanup: () => void;
}

function spawnStdioChild(cwd: string, spawnSpec: ResolvedSpawnCommand): StdioChildProcess {
  return NodeChildProcess.spawn(spawnSpec.command, [...spawnSpec.args], {
    cwd,
    shell: spawnSpec.shell,
    stdio: ["pipe", "pipe", "ignore"],
    env: process.env,
  });
}

class LspStdioClient implements CodeIntelSession {
  private readonly child: StdioChildProcess;
  private readonly onExit: () => void;
  private readonly framer = new ContentLengthFramer();
  private readonly pending = new Map<number, PendingRpc>();
  private readonly openDocs = new Map<string, { version: number; text: string }>();
  private nextId = 1;
  private alive = true;
  private disposed = false;

  private constructor(child: StdioChildProcess, onExit: () => void) {
    this.child = child;
    this.onExit = onExit;
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.framer.push(chunk, (message) => this.handleMessage(message));
    });
    this.child.stdin.on("error", () => {
      // Ignore broken-pipe writes during shutdown or process crash.
    });
    this.child.on("error", (error) => {
      this.failAll(error);
    });
    this.child.on("exit", () => {
      this.failAll(new Error("Language server exited"));
    });
  }

  static async start(
    cwd: string,
    spawnSpec: ResolvedSpawnCommand,
    onExit: () => void,
  ): Promise<LspStdioClient> {
    const child = spawnStdioChild(cwd, spawnSpec);
    const client = new LspStdioClient(child, onExit);
    const rootUri = NodeURL.pathToFileURL(cwd).href;
    try {
      await client.request("initialize", {
        processId: process.pid,
        clientInfo: { name: "t3code" },
        rootPath: cwd,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: NodePath.basename(cwd) || cwd }],
        capabilities: {
          textDocument: {
            synchronization: { dynamicRegistration: false },
            hover: { contentFormat: ["markdown", "plaintext"] },
            definition: { linkSupport: true },
            references: {},
          },
          workspace: {
            workspaceFolders: true,
          },
        },
      });
      client.notify("initialized", {});
      return client;
    } catch (error) {
      client.dispose();
      throw error;
    }
  }

  isAlive(): boolean {
    return this.alive;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.alive) {
      try {
        this.write({ jsonrpc: "2.0", id: this.nextId++, method: "shutdown", params: null });
        this.notify("exit", null);
      } catch {
        // Ignore write errors during shutdown.
      }
    }
    this.failAll(new Error("Language server disposed"));
    try {
      this.child.kill();
    } catch {
      // Ignore if already exited.
    }
  }

  private failAll(error: Error): void {
    const wasAlive = this.alive;
    this.alive = false;
    for (const entry of this.pending.values()) {
      entry.cleanup();
      entry.reject(error);
    }
    this.pending.clear();
    this.openDocs.clear();
    if (wasAlive) this.onExit();
  }

  private write(payload: unknown): void {
    if (!this.alive || !this.child.stdin.writable) return;
    const body = JSON.stringify(payload);
    const byteLength = Buffer.byteLength(body, "utf8");
    this.child.stdin.write(`Content-Length: ${byteLength}\r\n\r\n${body}`);
  }

  private notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!this.alive) {
      return Promise.reject(new Error("Language server is not running"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Language server request aborted"));
    }
    const id = this.nextId++;
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        this.notify("$/cancelRequest", { id });
        reject(new Error(`LSP ${method} request cancelled`));
      };
      combinedSignal.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => {
        combinedSignal.removeEventListener("abort", onAbort);
      };
      this.pending.set(id, { resolve, reject, cleanup });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    if ("id" in msg && !("method" in msg)) {
      const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      pending.cleanup();
      if ("error" in msg && msg.error) {
        pending.reject(new Error("LSP error response"));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    // Reply to server-to-client requests so servers like dart language-server never stall.
    if ("id" in msg && typeof msg.method === "string") {
      let result: unknown = null;
      if (msg.method === "workspace/configuration") {
        const params = msg.params as { items?: ReadonlyArray<unknown> } | undefined;
        result = Array.isArray(params?.items) ? params.items.map(() => ({})) : [];
      }
      this.write({ jsonrpc: "2.0", id: msg.id, result });
    }
  }

  private closeDocument(uri: string): void {
    if (!this.openDocs.delete(uri)) return;
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  private async ensureDocumentSynced(
    absolutePath: string,
    languageId: string,
    readFile: SafeReadFile,
    contents?: string,
  ): Promise<string | null> {
    const uri = NodeURL.pathToFileURL(absolutePath).href;
    const text = contents !== undefined ? contents : await readFile(absolutePath);
    if (text === null) return null;
    const existing = this.openDocs.get(uri);
    if (!existing) {
      if (this.openDocs.size >= MAX_OPEN_DOCS) {
        const oldestUri = this.openDocs.keys().next().value;
        if (oldestUri !== undefined) this.closeDocument(oldestUri);
      }
      this.openDocs.set(uri, { version: 1, text });
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text },
      });
    } else {
      // Refresh LRU ordering.
      this.openDocs.delete(uri);
      if (existing.text !== text) {
        const nextVersion = existing.version + 1;
        this.openDocs.set(uri, { version: nextVersion, text });
        this.notify("textDocument/didChange", {
          textDocument: { uri, version: nextVersion },
          contentChanges: [{ text }],
        });
      } else {
        this.openDocs.set(uri, existing);
      }
    }
    return uri;
  }

  private async withSyncedDocument<A>(
    absolutePath: string,
    languageId: string,
    readFile: SafeReadFile,
    contents: string | undefined,
    empty: A,
    run: (uri: string) => Promise<A>,
  ): Promise<A> {
    const uri = await this.ensureDocumentSynced(absolutePath, languageId, readFile, contents);
    if (uri === null) return empty;
    try {
      return await run(uri);
    } finally {
      // Close unsaved overlays after the call so discarded drafts never leak into shared lookups.
      if (contents !== undefined) {
        this.closeDocument(uri);
      }
    }
  }

  async hover(
    absolutePath: string,
    languageId: string,
    line: number,
    character: number,
    readFile: SafeReadFile,
    contents: string | undefined,
    signal: AbortSignal,
  ): Promise<LspHoverResult> {
    return await this.withSyncedDocument(
      absolutePath,
      languageId,
      readFile,
      contents,
      { markdown: null },
      async (uri) => {
        const result = await this.request(
          "textDocument/hover",
          { textDocument: { uri }, position: { line, character } },
          signal,
        );
        if (!result || typeof result !== "object") return { markdown: null };
        return { markdown: formatHoverContents((result as Record<string, unknown>).contents) };
      },
    );
  }

  async definition(
    absolutePath: string,
    languageId: string,
    line: number,
    character: number,
    readFile: SafeReadFile,
    contents: string | undefined,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<RawLocation>> {
    return await this.withSyncedDocument(
      absolutePath,
      languageId,
      readFile,
      contents,
      [],
      async (uri) => {
        const result = await this.request(
          "textDocument/definition",
          { textDocument: { uri }, position: { line, character } },
          signal,
        );
        return parseLspLocations(result);
      },
    );
  }

  async references(
    absolutePath: string,
    languageId: string,
    line: number,
    character: number,
    readFile: SafeReadFile,
    contents: string | undefined,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<RawLocation>> {
    return await this.withSyncedDocument(
      absolutePath,
      languageId,
      readFile,
      contents,
      [],
      async (uri) => {
        const result = await this.request(
          "textDocument/references",
          {
            textDocument: { uri },
            position: { line, character },
            context: { includeDeclaration: true },
          },
          signal,
        );
        return parseLspLocations(result);
      },
    );
  }
}

function formatTsDocParts(parts: unknown): string {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
    .join("");
}

class TsServerClient implements CodeIntelSession {
  private readonly child: StdioChildProcess;
  private readonly onExit: () => void;
  private readonly framer = new ContentLengthFramer();
  private readonly pending = new Map<number, PendingRpc>();
  private readonly openDocs = new Map<string, string>();
  private nextSeq = 1;
  private alive = true;
  private disposed = false;

  private constructor(child: StdioChildProcess, onExit: () => void) {
    this.child = child;
    this.onExit = onExit;
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.framer.push(chunk, (message) => this.handleMessage(message));
    });
    this.child.stdin.on("error", () => {
      // Ignore broken-pipe writes during shutdown or process crash.
    });
    this.child.on("error", (error) => {
      this.failAll(error);
    });
    this.child.on("exit", () => {
      this.failAll(new Error("tsserver exited"));
    });
  }

  static start(cwd: string, spawnSpec: ResolvedSpawnCommand, onExit: () => void): TsServerClient {
    return new TsServerClient(spawnStdioChild(cwd, spawnSpec), onExit);
  }

  isAlive(): boolean {
    return this.alive;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.alive) {
      try {
        this.send("exit", undefined);
      } catch {
        // Ignore write errors during shutdown.
      }
    }
    this.failAll(new Error("tsserver disposed"));
    try {
      this.child.kill();
    } catch {
      // Ignore if already exited.
    }
  }

  private failAll(error: Error): void {
    const wasAlive = this.alive;
    this.alive = false;
    for (const entry of this.pending.values()) {
      entry.cleanup();
      entry.reject(error);
    }
    this.pending.clear();
    this.openDocs.clear();
    if (wasAlive) this.onExit();
  }

  private send(command: string, args: unknown): number {
    const seq = this.nextSeq++;
    if (this.alive && this.child.stdin.writable) {
      this.child.stdin.write(
        `${JSON.stringify({ seq, type: "request", command, arguments: args })}\n`,
      );
    }
    return seq;
  }

  private request(command: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!this.alive) {
      return Promise.reject(new Error("tsserver is not running"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("tsserver request aborted"));
    }
    const seq = this.send(command, args);
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(seq);
        if (!entry) return;
        this.pending.delete(seq);
        entry.cleanup();
        reject(new Error(`tsserver ${command} request cancelled`));
      };
      combinedSignal.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => {
        combinedSignal.removeEventListener("abort", onAbort);
      };
      this.pending.set(seq, { resolve, reject, cleanup });
    });
  }

  private handleMessage(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    if (msg.type !== "response" || typeof msg.request_seq !== "number") return;
    const pending = this.pending.get(msg.request_seq);
    if (!pending) return;
    this.pending.delete(msg.request_seq);
    pending.cleanup();
    pending.resolve(msg.success === false ? null : (msg.body ?? null));
  }

  private closeDocument(absolutePath: string): void {
    if (!this.openDocs.delete(absolutePath)) return;
    this.send("close", { file: absolutePath });
  }

  private async withSyncedDocument<A>(
    absolutePath: string,
    readFile: SafeReadFile,
    contents: string | undefined,
    empty: A,
    run: () => Promise<A>,
  ): Promise<A> {
    const text = contents !== undefined ? contents : await readFile(absolutePath);
    if (text === null) return empty;
    const existing = this.openDocs.get(absolutePath);
    if (existing === undefined) {
      if (this.openDocs.size >= MAX_OPEN_DOCS) {
        const oldest = this.openDocs.keys().next().value;
        if (oldest !== undefined) this.closeDocument(oldest);
      }
      this.openDocs.set(absolutePath, text);
      this.send("open", { file: absolutePath, fileContent: text });
    } else {
      this.openDocs.delete(absolutePath);
      this.openDocs.set(absolutePath, text);
      if (existing !== text) {
        this.send("open", { file: absolutePath, fileContent: text });
      }
    }
    try {
      return await run();
    } finally {
      if (contents !== undefined) {
        this.closeDocument(absolutePath);
      }
    }
  }

  async hover(
    absolutePath: string,
    _languageId: string,
    line: number,
    character: number,
    readFile: SafeReadFile,
    contents: string | undefined,
    signal: AbortSignal,
  ): Promise<LspHoverResult> {
    return await this.withSyncedDocument(
      absolutePath,
      readFile,
      contents,
      { markdown: null },
      async () => {
        const body = await this.request(
          "quickinfo",
          { file: absolutePath, line: line + 1, offset: character + 1 },
          signal,
        );
        if (!body || typeof body !== "object") return { markdown: null };
        const record = body as Record<string, unknown>;
        const parts: string[] = [];
        if (typeof record.displayString === "string" && record.displayString.trim().length > 0) {
          parts.push(`\`\`\`ts\n${record.displayString.trim()}\n\`\`\``);
        }
        const docs = formatTsDocParts(record.documentation).trim();
        if (docs.length > 0) parts.push(docs);
        if (Array.isArray(record.tags)) {
          const tagLines: string[] = [];
          for (const tag of record.tags) {
            if (!tag || typeof tag !== "object") continue;
            const t = tag as Record<string, unknown>;
            const name = typeof t.name === "string" ? t.name : "";
            const text = formatTsDocParts(t.text).trim();
            if (name) tagLines.push(text ? `*@${name}* ${text}` : `*@${name}*`);
          }
          if (tagLines.length > 0) parts.push(tagLines.join("\n\n"));
        }
        return { markdown: parts.length > 0 ? parts.join("\n\n") : null };
      },
    );
  }

  async definition(
    absolutePath: string,
    _languageId: string,
    line: number,
    character: number,
    readFile: SafeReadFile,
    contents: string | undefined,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<RawLocation>> {
    return await this.withSyncedDocument(absolutePath, readFile, contents, [], async () => {
      const body = await this.request(
        "definition",
        { file: absolutePath, line: line + 1, offset: character + 1 },
        signal,
      );
      if (!Array.isArray(body)) return [];
      return body.flatMap((entry): RawLocation[] => {
        if (!entry || typeof entry !== "object") return [];
        const r = entry as Record<string, unknown>;
        const file = typeof r.file === "string" ? r.file : null;
        const start = r.start as { line?: number; offset?: number } | undefined;
        if (!file || typeof start?.line !== "number" || typeof start.offset !== "number") return [];
        return [
          {
            absolutePath: file,
            line: Math.max(1, start.line),
            character: Math.max(0, start.offset - 1),
          },
        ];
      });
    });
  }

  async references(
    absolutePath: string,
    _languageId: string,
    line: number,
    character: number,
    readFile: SafeReadFile,
    contents: string | undefined,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<RawLocation>> {
    return await this.withSyncedDocument(absolutePath, readFile, contents, [], async () => {
      const body = await this.request(
        "references",
        { file: absolutePath, line: line + 1, offset: character + 1 },
        signal,
      );
      if (!body || typeof body !== "object") return [];
      const refs = (body as { refs?: unknown }).refs;
      if (!Array.isArray(refs)) return [];
      return refs.flatMap((entry): RawLocation[] => {
        if (!entry || typeof entry !== "object") return [];
        const r = entry as Record<string, unknown>;
        const file = typeof r.file === "string" ? r.file : null;
        const start = r.start as { line?: number; offset?: number } | undefined;
        if (!file || typeof start?.line !== "number" || typeof start.offset !== "number") return [];
        const preview =
          typeof r.lineText === "string"
            ? r.lineText.trim().slice(0, MAX_PREVIEW_CHARS)
            : undefined;
        return [
          {
            absolutePath: file,
            line: Math.max(1, start.line),
            character: Math.max(0, start.offset - 1),
            ...(preview ? { preview } : {}),
          },
        ];
      });
    });
  }
}

function toClientFilePath(cwd: string, absolutePath: string): string {
  const resolvedCwd = NodePath.resolve(cwd);
  const resolvedTarget = NodePath.resolve(absolutePath);
  const relative = NodePath.relative(resolvedCwd, resolvedTarget);
  if (relative.length > 0 && !relative.startsWith("..") && !NodePath.isAbsolute(relative)) {
    return relative.split(NodePath.sep).join("/");
  }
  return resolvedTarget;
}

async function enrichLocations(
  cwd: string,
  rawLocations: ReadonlyArray<RawLocation>,
  includePreview: boolean,
  readFile: SafeReadFile,
): Promise<ReadonlyArray<LspLocation>> {
  const seen = new Set<string>();
  const deduped: RawLocation[] = [];
  for (const loc of rawLocations) {
    const key = `${loc.absolutePath}:${loc.line}:${loc.character}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(loc);
    if (deduped.length >= MAX_LOCATIONS) break;
  }

  const linesByFile = new Map<string, ReadonlyArray<string> | null>();
  if (includePreview) {
    const filesToRead = [
      ...new Set(deduped.filter((loc) => loc.preview === undefined).map((loc) => loc.absolutePath)),
    ];
    for (let i = 0; i < filesToRead.length; i += PREVIEW_READ_CONCURRENCY) {
      const batch = filesToRead.slice(i, i + PREVIEW_READ_CONCURRENCY);
      await Promise.all(
        batch.map(async (filePath) => {
          const text = await readFile(filePath);
          linesByFile.set(filePath, text === null ? null : text.split(/\r?\n/));
        }),
      );
    }
  }

  return deduped.map((loc) => {
    const clientPath = toClientFilePath(cwd, loc.absolutePath);
    const preview =
      loc.preview ??
      (includePreview
        ? linesByFile.get(loc.absolutePath)?.[loc.line - 1]?.trim().slice(0, MAX_PREVIEW_CHARS)
        : undefined);
    return {
      filePath: clientPath,
      line: loc.line,
      character: loc.character,
      ...(preview !== undefined && preview.length > 0 ? { preview } : {}),
    };
  });
}

function resolveAbsoluteTarget(cwd: string, filePath: string): string {
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return NodePath.join(NodeOS.homedir(), filePath.slice(2));
  }
  return NodePath.isAbsolute(filePath)
    ? NodePath.resolve(filePath)
    : NodePath.resolve(cwd, filePath);
}

interface SessionSlot {
  readonly sessionPromise: Promise<CodeIntelSession | null>;
  lastUsedAt: number;
  disposed: boolean;
}

const make = Effect.gen(function* () {
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const runPromise = Effect.runPromiseWith(services);
  const sessions = new Map<string, SessionSlot>();

  const disposeSlot = (slot: SessionSlot) => {
    slot.disposed = true;
    void slot.sessionPromise.then((session) => session?.dispose());
  };

  const getOrStartSlot = Effect.fnUntraced(function* (
    cwd: string,
    family: LspLanguageFamily,
    now: number,
  ) {
    const resolvedCwd = NodePath.resolve(cwd);
    const key = `${resolvedCwd}\0${family}`;
    const existing = sessions.get(key);
    if (existing && !existing.disposed) {
      existing.lastUsedAt = now;
      return existing;
    }

    const launch = yield* resolveServerLaunch(resolvedCwd, family).pipe(Effect.provide(services));
    if (!launch) return null;

    const removeIfCurrent = () => {
      if (sessions.get(key) === slot) {
        sessions.delete(key);
      }
    };

    const slot: SessionSlot = {
      sessionPromise: Promise.resolve(null),
      lastUsedAt: now,
      disposed: false,
    };

    const sessionPromise: Promise<CodeIntelSession | null> = (async () => {
      try {
        const session: CodeIntelSession =
          launch.protocol === "lsp"
            ? await LspStdioClient.start(resolvedCwd, launch.spawn, removeIfCurrent)
            : TsServerClient.start(resolvedCwd, launch.spawn, removeIfCurrent);
        if (slot.disposed) {
          session.dispose();
          return null;
        }
        return session;
      } catch {
        removeIfCurrent();
        return null;
      }
    })();

    const finalSlot: SessionSlot = Object.assign(slot, { sessionPromise });
    sessions.set(key, finalSlot);
    return finalSlot;
  });

  yield* Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const [key, slot] of sessions.entries()) {
      if (now - slot.lastUsedAt < IDLE_TTL_MS) continue;
      sessions.delete(key);
      disposeSlot(slot);
    }
  }).pipe(Effect.repeat(Schedule.spaced("60 seconds")), Effect.forkScoped);

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const slot of sessions.values()) {
        disposeSlot(slot);
      }
      sessions.clear();
    }),
  );

  const makeSafeReader = (cwd: string): SafeReadFile => {
    return (targetPath) =>
      runPromise(
        workspaceFileSystem.readFile({ cwd, relativePath: targetPath, allowMissing: true }).pipe(
          Effect.map((res) => (res.exists === false || res.truncated ? null : res.contents)),
          Effect.orElseSucceed(() => null),
        ),
      );
  };

  // Shares the enclosing LspService.hover / definition / references span.
  const runPositionOp = Effect.fnUntraced(function* <A>(
    operation: LspOperation,
    input: LspPositionInput,
    empty: A,
    execute: (
      session: CodeIntelSession,
      absolutePath: string,
      languageId: string,
      readFile: SafeReadFile,
      signal: AbortSignal,
    ) => Promise<A>,
  ) {
    yield* knownWorkspaces
      .assertContains(input.cwd)
      .pipe(Effect.mapError((cause) => new LspServiceError({ operation, cause })));
    const spec = detectLspLanguage(input.filePath);
    if (!spec) return empty;
    const now = yield* Clock.currentTimeMillis;
    const absolutePath = resolveAbsoluteTarget(input.cwd, input.filePath);
    const slot = yield* getOrStartSlot(input.cwd, spec.family, now);
    if (!slot) return empty;
    const readFile = makeSafeReader(input.cwd);
    return yield* Effect.tryPromise({
      try: async (signal) => {
        const session = await slot.sessionPromise;
        if (!session || !session.isAlive() || signal.aborted) return empty;
        return await execute(session, absolutePath, spec.languageId, readFile, signal);
      },
      catch: (cause) => new LspServiceError({ operation, cause }),
    });
  });

  const hover: LspService["Service"]["hover"] = Effect.fn("LspService.hover")(function* (input) {
    return yield* runPositionOp(
      "hover",
      input,
      { markdown: null },
      (session, absPath, langId, readFile, signal) =>
        session.hover(
          absPath,
          langId,
          input.line,
          input.character,
          readFile,
          input.contents,
          signal,
        ),
    );
  });

  const definition: LspService["Service"]["definition"] = Effect.fn("LspService.definition")(
    function* (input) {
      return yield* runPositionOp(
        "definition",
        input,
        { locations: [] },
        async (session, absPath, langId, readFile, signal) => {
          const raw = await session.definition(
            absPath,
            langId,
            input.line,
            input.character,
            readFile,
            input.contents,
            signal,
          );
          const locations = await enrichLocations(input.cwd, raw, raw.length > 1, readFile);
          return { locations };
        },
      );
    },
  );

  const references: LspService["Service"]["references"] = Effect.fn("LspService.references")(
    function* (input) {
      return yield* runPositionOp(
        "references",
        input,
        { locations: [] },
        async (session, absPath, langId, readFile, signal) => {
          const raw = await session.references(
            absPath,
            langId,
            input.line,
            input.character,
            readFile,
            input.contents,
            signal,
          );
          const locations = await enrichLocations(input.cwd, raw, true, readFile);
          return { locations };
        },
      );
    },
  );

  return LspService.of({ hover, definition, references });
});

export const layer = Layer.effect(LspService, make);
