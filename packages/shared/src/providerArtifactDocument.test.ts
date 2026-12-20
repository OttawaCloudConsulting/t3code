import { describe, expect, it } from "vite-plus/test";

import { providerArtifactDocument } from "./providerArtifactDocument.ts";

describe("providerArtifactDocument", () => {
  it("sandboxes untrusted HTML and supports inert mode", () => {
    const wrapped = providerArtifactDocument(
      '<html><head></head><body>"></iframe><script>top.location="https://example.com"</script>',
    );
    const frame = /<iframe sandbox="allow-scripts"[^>]* srcdoc="([^"]*)"/.exec(wrapped);
    expect(frame?.[1]).toContain("&lt;script>top.location=&quot;https://example.com&quot;");
    expect(wrapped.match(/<script/g)).toBeNull();
    expect(wrapped.match(/<iframe/g)).toHaveLength(1);
    expect(wrapped).toContain("default-src 'none'");

    const inert = providerArtifactDocument("<script>x()</script>", { inert: true });
    expect(inert).toContain('<iframe sandbox="" ');
    expect(inert).not.toContain("script-src");
    expect(inert).not.toContain("allow-scripts");
  });

  it("scopes base-uri and /_runtime/ to valid UUID origins only", () => {
    const id = "AAAAAAAA-1111-4111-8111-111111111111";
    const origin = "https://aaaaaaaa-1111-4111-8111-111111111111.frame.claudeusercontent.com";
    const wrapped = providerArtifactDocument("<!doctype html><title>t</title>", { artifactId: id });
    expect(wrapped).toContain(
      `srcdoc="&lt;!doctype html>&lt;base href=&quot;${origin}/&quot; target=&quot;_blank&quot;>&lt;title>`,
    );
    expect(wrapped).toContain(`script-src 'unsafe-inline' data: ${origin}/_runtime/ https://`);
    expect(wrapped).toContain(`base-uri ${origin}/"`);
    expect(wrapped).not.toContain("connect-src");

    const unknown = providerArtifactDocument("<head></head>", { artifactId: "evil.example/x" });
    expect(unknown).toContain('srcdoc="&lt;head>&lt;base target=&quot;_blank&quot;>&lt;/head>"');
    expect(unknown).toContain("base-uri 'none'");
    expect(unknown).not.toContain("evil.example");
  });
});
