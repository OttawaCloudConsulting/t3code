// What claude.ai lets an artifact page load, so a page can do no more here than at its own address.
const SCRIPT_HOSTS = [
  "https://cdnjs.cloudflare.com",
  "https://cdn.jsdelivr.net/npm/",
  "https://cdn.jsdelivr.net/pyodide/",
  "https://cdn.jsdelivr.net/gh/python-visualization/",
  "https://unpkg.com",
  "https://cdn.tailwindcss.com",
  "https://code.jquery.com",
  "https://cdn.plot.ly",
];
const STYLE_HOSTS = [
  "https://fonts.googleapis.com",
  "https://cdnjs.cloudflare.com",
  "https://cdn.jsdelivr.net/npm/",
  "https://unpkg.com",
];
const FONT_HOSTS = [
  "https://fonts.gstatic.com",
  "https://cdnjs.cloudflare.com",
  "https://cdn.jsdelivr.net/npm/",
  "https://unpkg.com",
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The address claude.ai runs an artifact's page at. Only the libraries under `/_runtime/` are
 * public there; the page's own files need the viewer's claude.ai session.
 */
export function claudeArtifactOrigin(artifactId: string): string | undefined {
  return UUID.test(artifactId)
    ? `https://${artifactId.toLowerCase()}.frame.claudeusercontent.com`
    : undefined;
}

// `data:` adds nothing a page cannot already do inline; a page's own files arrive as such URLs.
function policy(origin: string | undefined, inert: boolean) {
  const runtime = origin === undefined ? [] : [`${origin}/_runtime/`];
  return [
    "default-src 'none'",
    ...(inert
      ? []
      : [`script-src 'unsafe-inline' data: ${[...runtime, ...SCRIPT_HOSTS].join(" ")}`]),
    `style-src 'unsafe-inline' data: ${[...runtime, ...STYLE_HOSTS].join(" ")}`,
    `font-src data: ${[...runtime, ...FONT_HOSTS].join(" ")}`,
    "img-src data: blob:",
    "media-src data: blob:",
    ...(inert ? [] : ["worker-src blob:"]),
    "form-action 'none'",
    `base-uri ${origin === undefined ? "'none'" : `${origin}/`}`,
  ].join("; ");
}

/**
 * A document for a sandboxed frame's `srcdoc` that shows an untrusted artifact page. The page sits
 * in a second sandboxed frame so it inherits this policy and can reach no host outside it. An
 * `inert` page runs no script at all.
 */
export function providerArtifactDocument(
  html: string,
  options: { readonly artifactId?: string; readonly inert?: boolean } = {},
) {
  const origin =
    options.artifactId === undefined ? undefined : claudeArtifactOrigin(options.artifactId);
  const inert = options.inert === true;
  // Paths resolve against the page's own address, where its `/_runtime/` libraries are. Link
  // clicks go to a new window, which the sandbox refuses: a link followed in place would swap
  // the page for a navigation this policy blocks.
  const base = `<base${origin === undefined ? "" : ` href="${origin}/"`} target="_blank">`;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  // Without a head tag the base goes after the doctype: ahead of it, the page would lose its
  // standards mode.
  const at =
    head === null
      ? (/^\s*<!doctype[^>]*>/i.exec(html)?.[0].length ?? 0)
      : head.index + head[0].length;
  const page = html.slice(0, at) + base + html.slice(at);
  const escaped = page.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy(origin, inert)}"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><body style="margin:0"><iframe sandbox="${inert ? "" : "allow-scripts"}" referrerpolicy="no-referrer" srcdoc="${escaped}" style="display:block;width:100%;height:100dvh;border:0"></iframe>`;
}
