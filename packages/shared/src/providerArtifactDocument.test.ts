import { describe, expect, it } from "vite-plus/test";

import { providerArtifactDocument } from "./providerArtifactDocument.ts";

describe("providerArtifactDocument", () => {
  it("keeps a page that tries to close its frame inside the sandboxed frame", () => {
    const wrapped = providerArtifactDocument(
      '<html><head></head><body>"></iframe><script>top.location="https://example.com"</script>',
    );
    const frame = /<iframe sandbox="allow-scripts"[^>]* srcdoc="([^"]*)"/.exec(wrapped);
    expect(frame?.[1]).toContain("&lt;script>top.location=&quot;https://example.com&quot;");
    expect(wrapped.match(/<script/g)).toBeNull();
    expect(wrapped.match(/<iframe/g)).toHaveLength(1);
    expect(wrapped).toContain("default-src 'none'");
  });
});
