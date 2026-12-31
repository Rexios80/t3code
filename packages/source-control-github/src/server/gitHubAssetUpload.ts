import { PositiveInt } from "@t3tools/contracts/baseSchemas";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type { ProviderUploadedAsset } from "@t3tools/source-control-core/server/PullRequestProvider";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

const UPLOAD_ENDPOINT = "https://uploads.github.com/user-attachments/assets";
const USER_ATTACHMENT_URL_PREFIX = "https://github.com/user-attachments/";
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_UPLOAD_RESPONSE_BYTES = 64 * 1024;
const UPLOAD_TIMEOUT = Duration.seconds(120);

interface MediaTypeSpec {
  readonly mimeType: string;
  readonly isVideo: boolean;
}

const MEDIA_TYPES: Readonly<Record<string, MediaTypeSpec>> = {
  png: { mimeType: "image/png", isVideo: false },
  jpg: { mimeType: "image/jpeg", isVideo: false },
  jpeg: { mimeType: "image/jpeg", isVideo: false },
  gif: { mimeType: "image/gif", isVideo: false },
  webp: { mimeType: "image/webp", isVideo: false },
  svg: { mimeType: "image/svg+xml", isVideo: false },
  mov: { mimeType: "video/quicktime", isVideo: true },
  mp4: { mimeType: "video/mp4", isVideo: true },
  webm: { mimeType: "video/webm", isVideo: true },
};

const decodeRepositoryId = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: PositiveInt })),
);

const decodeUploadUrl = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String })),
);

export class GitHubAssetUploadError extends Schema.TaggedError<GitHubAssetUploadError>()(
  "GitHubAssetUploadError",
  {
    reason: Schema.Literals([
      "unsupported-host",
      "invalid-repository",
      "file-not-found",
      "not-a-file",
      "unsupported-type",
      "file-too-large",
      "file-unreadable",
      "user-token-required",
      "repository-id-unavailable",
      "upload-http-error",
      "invalid-response",
    ]),
    host: Schema.optional(Schema.String),
    repository: Schema.optional(Schema.String),
    path: Schema.optional(Schema.String),
    fileName: Schema.optional(Schema.String),
    sizeBytes: Schema.optional(Schema.String),
    maxBytes: Schema.optional(Schema.Number),
    status: Schema.optional(Schema.Int),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported-host":
        return `GitHub user-attachments upload is only supported on github.com (got ${this.host ?? "unknown"}).`;
      case "invalid-repository":
        return `Invalid repository "${this.repository ?? ""}" (expected owner/repo).`;
      case "file-not-found":
        return `File not found: ${this.path ?? ""}`;
      case "not-a-file":
        return `Not a regular file: ${this.path ?? ""}`;
      case "unsupported-type":
        return `Unsupported media type for "${this.fileName ?? this.path ?? ""}". Allowed types: png, jpg, jpeg, gif, webp, svg, mov, mp4, webm.`;
      case "file-too-large":
        return `File "${this.fileName ?? this.path ?? ""}" is too large for GitHub attachments (${this.sizeBytes ?? "0"} bytes; max ${this.maxBytes ?? 0} bytes).`;
      case "file-unreadable":
        return `Could not read file: ${this.path ?? ""}`;
      case "user-token-required":
        return "GitHub user-attachments require a user token (ghs_ Actions/App tokens are rejected). Run `gh auth login --hostname github.com`.";
      case "repository-id-unavailable":
        return `Could not resolve numeric repository id for ${this.repository ?? "repository"}.`;
      case "upload-http-error":
        return this.status === 404
          ? `GitHub asset upload failed with HTTP 404 for "${this.fileName ?? ""}". This endpoint rejects Actions/App tokens; use a user token from \`gh auth login --hostname github.com\`.`
          : `GitHub asset upload failed with HTTP ${this.status ?? 0} for "${this.fileName ?? ""}".`;
      case "invalid-response":
        return `GitHub asset upload returned no valid user-attachments URL for "${this.fileName ?? ""}".`;
    }
  }
}

function mediaTypeFor(name: string): MediaTypeSpec | undefined {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return undefined;
  return MEDIA_TYPES[name.slice(dot + 1).toLowerCase()];
}

function parseOwnerRepo(
  repository: string,
): { readonly owner: string; readonly repo: string } | null {
  const segments = repository.trim().split("/");
  if (
    segments.length !== 2 ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    return null;
  }
  return { owner: segments[0]!, repo: segments[1]! };
}

interface ValidatedAssetFile {
  readonly inputPath: string;
  readonly resolvedPath: string;
  readonly name: string;
  readonly mimeType: string;
  readonly isVideo: boolean;
  readonly maxBytes: number;
}

export const makeGitHubAssetUpload = Effect.gen(function* () {
  const credentials = yield* GitHubCredentials.GitHubCredentials;
  const rest = yield* GitHubRest.GitHubRest;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const validateFile = Effect.fnUntraced(function* (cwd: string, inputPath: string) {
    const resolvedPath = path.isAbsolute(inputPath) ? inputPath : path.resolve(cwd, inputPath);
    const name = path.basename(resolvedPath);
    const info = yield* fileSystem.stat(resolvedPath).pipe(
      Effect.mapError(
        (cause) =>
          new GitHubAssetUploadError({
            reason: cause.reason._tag === "NotFound" ? "file-not-found" : "file-unreadable",
            path: inputPath,
            cause,
          }),
      ),
    );
    if (info.type !== "File") {
      return yield* new GitHubAssetUploadError({ reason: "not-a-file", path: inputPath });
    }
    const spec = mediaTypeFor(name);
    if (spec === undefined) {
      return yield* new GitHubAssetUploadError({
        reason: "unsupported-type",
        path: inputPath,
        fileName: name,
      });
    }
    const maxBytes = spec.isVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    if (info.size > BigInt(maxBytes)) {
      return yield* new GitHubAssetUploadError({
        reason: "file-too-large",
        path: inputPath,
        fileName: name,
        sizeBytes: info.size.toString(),
        maxBytes,
      });
    }
    return {
      inputPath,
      resolvedPath,
      name,
      mimeType: spec.mimeType,
      isVideo: spec.isVideo,
      maxBytes,
    } satisfies ValidatedAssetFile;
  });

  const uploadSingle = Effect.fnUntraced(function* (
    file: ValidatedAssetFile,
    repositoryId: number,
    token: string,
  ) {
    const bytes = yield* fileSystem.readFile(file.resolvedPath).pipe(
      Effect.mapError(
        (cause) =>
          new GitHubAssetUploadError({
            reason: "file-unreadable",
            path: file.inputPath,
            cause,
          }),
      ),
    );
    if (bytes.byteLength > file.maxBytes) {
      return yield* new GitHubAssetUploadError({
        reason: "file-too-large",
        path: file.inputPath,
        fileName: file.name,
        sizeBytes: String(bytes.byteLength),
        maxBytes: file.maxBytes,
      });
    }
    const uploadUrl = `${UPLOAD_ENDPOINT}?name=${encodeURIComponent(file.name)}&content_type=${encodeURIComponent(file.mimeType)}&repository_id=${repositoryId}`;
    const request = HttpClientRequest.post(uploadUrl).pipe(
      HttpClientRequest.setHeaders({
        accept: "application/json",
        "x-github-api-version": "2022-11-28",
        authorization: `Bearer ${token}`,
        "user-agent": "t3code",
      }),
      HttpClientRequest.setBody(HttpBody.uint8Array(bytes, "application/octet-stream")),
    );
    const { status, body } = yield* Effect.scoped(
      Effect.gen(function* () {
        const response = yield* httpClient
          .execute(request)
          .pipe(Effect.provideService(HttpClient.TracerDisabledWhen, () => true));
        const collected = yield* collectUint8StreamText({
          stream: response.stream,
          maxBytes: MAX_UPLOAD_RESPONSE_BYTES,
        }).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "EmptyBodyError",
            () => Effect.succeed({ text: "", truncated: false, invalidUtf8: false }),
          ),
        );
        return { status: response.status, body: collected.text };
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new GitHubRequestPolicy.GitHubApiRequestError({
            host: "uploads.github.com",
            operation: "uploadAssets",
            cause,
          }),
      ),
      Effect.timeoutOrElse({
        duration: UPLOAD_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new GitHubRequestPolicy.GitHubApiRequestError({
              host: "uploads.github.com",
              operation: "uploadAssets",
              cause: new Cause.TimeoutError(),
            }),
          ),
      }),
    );
    if (status !== 200 && status !== 201) {
      return yield* new GitHubAssetUploadError({
        reason: "upload-http-error",
        fileName: file.name,
        status,
      });
    }
    const decoded = decodeUploadUrl(body);
    if (Option.isNone(decoded) || !decoded.value.url.startsWith(USER_ATTACHMENT_URL_PREFIX)) {
      return yield* new GitHubAssetUploadError({
        reason: "invalid-response",
        fileName: file.name,
      });
    }
    const url = decoded.value.url;
    // GitHub's inline video player only activates for a bare URL.
    const markdown = file.isVideo ? url : `![${file.name}](${url})`;
    return {
      path: file.inputPath,
      name: file.name,
      mimeType: file.mimeType,
      url,
      markdown,
    } satisfies ProviderUploadedAsset;
  });

  return Effect.fn("GitHubAssetUpload.uploadAssets")(function* (input: {
    readonly cwd: string;
    readonly host: string;
    readonly repository: string;
    readonly paths: ReadonlyArray<string>;
  }) {
    const host = normalizeHost(input.host);
    if (host !== "github.com") {
      return yield* new GitHubAssetUploadError({ reason: "unsupported-host", host });
    }
    const parsed = parseOwnerRepo(input.repository);
    if (parsed === null) {
      return yield* new GitHubAssetUploadError({
        reason: "invalid-repository",
        repository: input.repository,
      });
    }
    const files = yield* Effect.forEach(input.paths, (filePath) =>
      validateFile(input.cwd, filePath),
    );
    const held = yield* credentials
      .get("github.com", `${parsed.owner}/${parsed.repo}`, { ignoreAppTokens: true })
      .pipe(
        Effect.catchTags({
          GitHubNotSignedInError: (cause) =>
            Effect.fail(new GitHubAssetUploadError({ reason: "user-token-required", cause })),
        }),
      );
    const token = Redacted.value(held.token);
    if (token.startsWith("ghs_")) {
      return yield* new GitHubAssetUploadError({ reason: "user-token-required" });
    }
    const repoResponse = yield* rest
      .rest({
        host: "github.com",
        operation: "resolveRepositoryId",
        path: `repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
      })
      .pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
          host: "github.com",
          token: held.token,
          credentialFingerprint: held.fingerprint,
          ...(held.source === undefined ? {} : { source: held.source }),
          ...(held.account === undefined ? {} : { account: held.account }),
        }),
      );
    const decodedRepo = decodeRepositoryId(repoResponse.body);
    if (Option.isNone(decodedRepo)) {
      return yield* new GitHubAssetUploadError({
        reason: "repository-id-unavailable",
        repository: `${parsed.owner}/${parsed.repo}`,
      });
    }
    return yield* Effect.forEach(files, (file) => uploadSingle(file, decodedRepo.value.id, token));
  });
});
