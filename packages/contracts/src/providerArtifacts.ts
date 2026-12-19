import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/** A page the provider's account hosts, such as a Claude artifact. */
export const ProviderArtifact = Schema.Struct({
  id: TrimmedNonEmptyString,
  title: Schema.String,
  url: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
  /** Opens only at `url`: the provider serves no document for it. */
  external: Schema.Boolean,
  /** The template it was made from, such as Docs or Slides. */
  typeLabel: Schema.optional(TrimmedNonEmptyString),
  shared: Schema.Boolean,
  updatedAt: Schema.optional(IsoDateTime),
});
export type ProviderArtifact = typeof ProviderArtifact.Type;

export const ProviderListArtifactsInput = Schema.Struct({
  instanceId: ProviderInstanceId,
});
export type ProviderListArtifactsInput = typeof ProviderListArtifactsInput.Type;

export const ProviderListArtifactsResult = Schema.Struct({
  artifacts: Schema.Array(ProviderArtifact),
  /** The provider held back entries past its own limit. */
  truncated: Schema.Boolean,
});
export type ProviderListArtifactsResult = typeof ProviderListArtifactsResult.Type;

export const ProviderReadArtifactInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  artifactId: TrimmedNonEmptyString,
});
export type ProviderReadArtifactInput = typeof ProviderReadArtifactInput.Type;

/**
 * `html` is untrusted and may be written by people other than the user: render it only in a
 * sandboxed frame. `external` pages need the provider's own site, which holds their runtime.
 */
export const ProviderReadArtifactResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("document"),
    html: Schema.String,
    /** A still picture of an artifact whose own editor does not run here: show it with scripts off. */
    inert: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("external"),
    reason: Schema.Literals(["capabilities", "editor", "files", "size"]),
  }),
]);
export type ProviderReadArtifactResult = typeof ProviderReadArtifactResult.Type;
