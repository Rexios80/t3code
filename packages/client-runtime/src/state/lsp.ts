import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

export function createLspEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    hover: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:lsp:hover",
      tag: WS_METHODS.lspHover,
    }),
    definition: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:lsp:definition",
      tag: WS_METHODS.lspDefinition,
    }),
    references: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:lsp:references",
      tag: WS_METHODS.lspReferences,
    }),
  };
}
