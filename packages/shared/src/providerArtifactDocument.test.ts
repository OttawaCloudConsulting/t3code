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

  it("resolves a page's paths against its own address and lets in only that address's libraries", () => {
    const id = "9F10FD6C-b901-4dd2-9ca6-0fdf28117587";
    const origin = "https://9f10fd6c-b901-4dd2-9ca6-0fdf28117587.frame.claudeusercontent.com";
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

  it("gives an inert page a frame and a policy that run no script", () => {
    const wrapped = providerArtifactDocument("<script>x()</script>", { inert: true });
    expect(wrapped).toContain('<iframe sandbox="" ');
    expect(wrapped).not.toContain("script-src");
    expect(wrapped).not.toContain("allow-scripts");
  });
});
