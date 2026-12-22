import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ProviderArtifact = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: Schema.String,
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
  external: Schema.Boolean,
  typeLabel: Schema.optional(TrimmedNonEmptyString),
  shared: Schema.Boolean,
  updatedAt: Schema.optional(IsoDateTime),
});
export type ProviderArtifact = typeof ProviderArtifact.Type;

export const ProviderListArtifactsResult = Schema.Struct({
  artifacts: Schema.Array(ProviderArtifact),
  truncated: Schema.Boolean,
});
export type ProviderListArtifactsResult = typeof ProviderListArtifactsResult.Type;

// `html` is untrusted: render in a sandboxed iframe, with scripts disabled when `inert` is true.
export const ProviderReadArtifactResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("document"),
    html: Schema.String,
    inert: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("external"),
    reason: Schema.Literals(["capabilities", "editor", "files", "size"]),
  }),
]);
export type ProviderReadArtifactResult = typeof ProviderReadArtifactResult.Type;
