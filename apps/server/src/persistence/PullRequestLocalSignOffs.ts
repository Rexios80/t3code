import * as Context from "effect/Context";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

import {
  PersistenceDecodeError,
  PersistenceSqlError,
  type PullRequestLocalSignOffsRepositoryError,
} from "./Errors.ts";

const PullRequestLocalSignOffScope = Schema.Struct({
  provider: SourceControlProviderKind,
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  viewer: Schema.String,
});
type PullRequestLocalSignOffScope = typeof PullRequestLocalSignOffScope.Type;

const PullRequestLocalSignOffHostScope = Schema.Struct({
  provider: SourceControlProviderKind,
  host: Schema.String,
  viewer: Schema.String,
});
type PullRequestLocalSignOffHostScope = typeof PullRequestLocalSignOffHostScope.Type;

const PullRequestLocalSignOffRecord = Schema.Struct({
  headSha: Schema.String,
  patchHash: Schema.NullOr(Schema.String),
});
export type PullRequestLocalSignOffRecord = typeof PullRequestLocalSignOffRecord.Type;

const PullRequestLocalSignOffEntry = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  headSha: Schema.String,
  patchHash: Schema.NullOr(Schema.String),
});
type PullRequestLocalSignOffEntry = typeof PullRequestLocalSignOffEntry.Type;

interface SetPullRequestLocalSignOffInput extends PullRequestLocalSignOffScope {
  readonly headSha: string | null;
  readonly patchHash?: string | null | undefined;
  readonly signedOffAt: string;
}

interface ReconcilePullRequestLocalSignOffHeadInput extends PullRequestLocalSignOffScope {
  readonly expectedHeadSha: string;
  readonly nextHeadSha: string | null;
}

export class PullRequestLocalSignOffsRepository extends Context.Service<
  PullRequestLocalSignOffsRepository,
  {
    readonly get: (
      input: PullRequestLocalSignOffScope,
    ) => Effect.Effect<
      PullRequestLocalSignOffRecord | null,
      PullRequestLocalSignOffsRepositoryError
    >;
    readonly listByProviderHost: (
      input: PullRequestLocalSignOffHostScope,
    ) => Effect.Effect<
      ReadonlyArray<PullRequestLocalSignOffEntry>,
      PullRequestLocalSignOffsRepositoryError
    >;
    readonly set: (
      input: SetPullRequestLocalSignOffInput,
    ) => Effect.Effect<void, PullRequestLocalSignOffsRepositoryError>;
    readonly reconcileHead: (
      input: ReconcilePullRequestLocalSignOffHeadInput,
    ) => Effect.Effect<void, PullRequestLocalSignOffsRepositoryError>;
  }
>()("t3/persistence/PullRequestLocalSignOffs/PullRequestLocalSignOffsRepository") {}

function toSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): PullRequestLocalSignOffsRepositoryError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(decodeOperation, cause)
      : new PersistenceSqlError({ operation: sqlOperation, cause });
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS pull_request_local_sign_offs (
      provider TEXT NOT NULL,
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      viewer TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      patch_hash TEXT,
      signed_off_at TEXT NOT NULL,
      PRIMARY KEY (provider, host, repository, number, viewer)
    ) WITHOUT ROWID
  `.pipe(Effect.orDie);

  const columns = yield* sql<{ readonly name: string }>`
    PRAGMA table_info(pull_request_local_sign_offs)
  `.pipe(Effect.orDie);
  if (!columns.some((column) => column.name === "patch_hash")) {
    yield* sql`ALTER TABLE pull_request_local_sign_offs ADD COLUMN patch_hash TEXT`.pipe(
      Effect.orDie,
    );
  }

  const getRow = SqlSchema.findOneOption({
    Request: PullRequestLocalSignOffScope,
    Result: PullRequestLocalSignOffRecord,
    execute: ({ provider, host, repository, number, viewer }) =>
      sql`
        SELECT
          head_sha AS "headSha",
          patch_hash AS "patchHash"
        FROM pull_request_local_sign_offs
        WHERE provider = ${provider}
          AND host = ${host}
          AND repository = ${repository}
          AND number = ${number}
          AND viewer = ${viewer}
      `,
  });

  const listRows = SqlSchema.findAll({
    Request: PullRequestLocalSignOffHostScope,
    Result: PullRequestLocalSignOffEntry,
    execute: ({ provider, host, viewer }) =>
      sql`
        SELECT
          repository AS "repository",
          number AS "number",
          head_sha AS "headSha",
          patch_hash AS "patchHash"
        FROM pull_request_local_sign_offs
        WHERE provider = ${provider}
          AND host = ${host}
          AND viewer = ${viewer}
      `,
  });

  return PullRequestLocalSignOffsRepository.of({
    get: Effect.fn("PullRequestLocalSignOffsRepository.get")(function (input) {
      return getRow(input).pipe(
        NodeSqliteClient.readOnly,
        Effect.map((row) => (row._tag === "Some" ? row.value : null)),
        Effect.mapError(
          toSqlOrDecodeError("getPullRequestLocalSignOff", "PullRequestLocalSignOff"),
        ),
      );
    }),

    listByProviderHost: Effect.fn("PullRequestLocalSignOffsRepository.listByProviderHost")(
      function (input) {
        return listRows(input).pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError(
            toSqlOrDecodeError("listPullRequestLocalSignOffs", "PullRequestLocalSignOffEntry"),
          ),
        );
      },
    ),

    set: Effect.fn("PullRequestLocalSignOffsRepository.set")(function (input) {
      return (
        input.headSha === null
          ? sql`
              DELETE FROM pull_request_local_sign_offs
              WHERE provider = ${input.provider}
                AND host = ${input.host}
                AND repository = ${input.repository}
                AND number = ${input.number}
                AND viewer = ${input.viewer}
            `
          : sql`
              INSERT INTO pull_request_local_sign_offs (
                provider,
                host,
                repository,
                number,
                viewer,
                head_sha,
                patch_hash,
                signed_off_at
              )
              VALUES (
                ${input.provider},
                ${input.host},
                ${input.repository},
                ${input.number},
                ${input.viewer},
                ${input.headSha},
                ${input.patchHash ?? null},
                ${input.signedOffAt}
              )
              ON CONFLICT (provider, host, repository, number, viewer)
              DO UPDATE SET
                head_sha = excluded.head_sha,
                patch_hash = excluded.patch_hash,
                signed_off_at = excluded.signed_off_at
            `
      ).pipe(
        Effect.asVoid,
        Effect.mapError(
          (cause) => new PersistenceSqlError({ operation: "setPullRequestLocalSignOff", cause }),
        ),
      );
    }),

    reconcileHead: Effect.fn("PullRequestLocalSignOffsRepository.reconcileHead")(function (input) {
      return (
        input.nextHeadSha === null
          ? sql`
              DELETE FROM pull_request_local_sign_offs
              WHERE provider = ${input.provider}
                AND host = ${input.host}
                AND repository = ${input.repository}
                AND number = ${input.number}
                AND viewer = ${input.viewer}
                AND head_sha = ${input.expectedHeadSha}
            `
          : sql`
              UPDATE pull_request_local_sign_offs
              SET head_sha = ${input.nextHeadSha}
              WHERE provider = ${input.provider}
                AND host = ${input.host}
                AND repository = ${input.repository}
                AND number = ${input.number}
                AND viewer = ${input.viewer}
                AND head_sha = ${input.expectedHeadSha}
            `
      ).pipe(
        Effect.asVoid,
        Effect.mapError(
          (cause) =>
            new PersistenceSqlError({ operation: "reconcilePullRequestLocalSignOffHead", cause }),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(PullRequestLocalSignOffsRepository, make);
