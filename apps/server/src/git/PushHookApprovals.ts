import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

const PUSH_HOOK_APPROVALS_FILE = "push-hook-approvals.json";
const MAX_APPROVED_DIGESTS = 256;

const PersistedPushHookApprovalsJson = Schema.fromJsonString(
  Schema.Struct({ digests: Schema.Array(Schema.String) }),
);
const decodePersisted = Schema.decodeUnknownEffect(PersistedPushHookApprovalsJson);
const encodePersisted = Schema.encodeSync(PersistedPushHookApprovalsJson);

/**
 * Push-hook digests a person has approved for this server, persisted across calls, threads,
 * worktrees, and restarts. Any edit to a covered hook file or configured command produces a new
 * digest and prompts again.
 */
export class PushHookApprovals extends Context.Service<
  PushHookApprovals,
  {
    readonly isApproved: (digest: string) => Effect.Effect<boolean>;
    readonly approve: (digest: string) => Effect.Effect<void>;
  }
>()("t3/git/PushHookApprovals") {}

const makeStore = Effect.fn("PushHookApprovals.makeStore")(function* (
  initial: ReadonlySet<string>,
  persist?: (digests: ReadonlyArray<string>) => Effect.Effect<void>,
) {
  const approved = yield* Ref.make<ReadonlySet<string>>(initial);
  const persistLock = yield* Semaphore.make(1);

  return PushHookApprovals.of({
    isApproved: Effect.fn("PushHookApprovals.isApproved")(function* (digest) {
      return (yield* Ref.get(approved)).has(digest);
    }),
    approve: Effect.fn("PushHookApprovals.approve")(function* (digest) {
      yield* persistLock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(approved);
          if (current.has(digest)) return;
          const next = new Set([...current, digest].slice(-MAX_APPROVED_DIGESTS));
          yield* Ref.set(approved, next);
          if (persist !== undefined) {
            yield* persist([...next]);
          }
        }),
      );
    }),
  });
});

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filePath = path.join(stateDir, PUSH_HOOK_APPROVALS_FILE);

  const initial = yield* fileSystem.readFileString(filePath).pipe(
    Effect.flatMap(decodePersisted),
    Effect.map((persisted) => new Set(persisted.digests.slice(-MAX_APPROVED_DIGESTS))),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed(new Set<string>()),
    ),
    Effect.catch((error) =>
      Effect.logWarning("Failed to load approved push hook digests; starting empty.", {
        errorTag: error._tag,
      }).pipe(Effect.as(new Set<string>())),
    ),
  );

  return yield* makeStore(initial, (digests) =>
    writeFileStringAtomically({
      filePath,
      contents: `${encodePersisted({ digests })}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catch((error) =>
        Effect.logWarning("Failed to persist approved push hook digests.", {
          errorTag: error._tag,
        }),
      ),
    ),
  );
});

export const layer = Layer.effect(PushHookApprovals, make);

export const layerMemory = Layer.effect(PushHookApprovals, makeStore(new Set()));
