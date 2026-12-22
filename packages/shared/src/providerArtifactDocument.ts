// Same CDN allowlist claude.ai grants an artifact page.
const COMMON_HOSTS = [
  "https://cdnjs.cloudflare.com",
  "https://cdn.jsdelivr.net/npm/",
  "https://unpkg.com",
];
const SCRIPT_HOSTS = [
  ...COMMON_HOSTS,
  "https://cdn.jsdelivr.net/pyodide/",
  "https://cdn.jsdelivr.net/gh/python-visualization/",
  "https://cdn.tailwindcss.com",
  "https://code.jquery.com",
  "https://cdn.plot.ly",
];
const STYLE_HOSTS = ["https://fonts.googleapis.com", ...COMMON_HOSTS];
const FONT_HOSTS = ["https://fonts.gstatic.com", ...COMMON_HOSTS];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Only /_runtime/ libraries are public at this origin; a page's own files require a claude.ai session.
export function claudeArtifactOrigin(artifactId: string): string | undefined {
  return UUID.test(artifactId)
    ? `https://${artifactId.toLowerCase()}.frame.claudeusercontent.com`
    : undefined;
}

function policy(origin: string | undefined, inert: boolean) {
  const runtime = origin ? [`${origin}/_runtime/`] : [];
  return [
    "default-src 'none'",
    // data: adds nothing inline scripts/styles cannot do, and bundled files arrive as data URLs.
    ...(inert
      ? []
      : [`script-src 'unsafe-inline' data: ${[...runtime, ...SCRIPT_HOSTS].join(" ")}`]),
    `style-src 'unsafe-inline' data: ${[...runtime, ...STYLE_HOSTS].join(" ")}`,
    `font-src data: ${[...runtime, ...FONT_HOSTS].join(" ")}`,
    "img-src data: blob:",
    "media-src data: blob:",
    ...(inert ? [] : ["worker-src blob:"]),
    "form-action 'none'",
    `base-uri ${origin ? `${origin}/` : "'none'"}`,
  ].join("; ");
}

// Nested sandboxed iframe inherits the outer CSP; `inert` disables scripts completely.
export function providerArtifactDocument(
  html: string,
  options: { readonly artifactId?: string; readonly inert?: boolean } = {},
) {
  const origin = options.artifactId ? claudeArtifactOrigin(options.artifactId) : undefined;
  const inert = options.inert === true;
  // target="_blank" forces link clicks into a new window the sandbox blocks instead of navigating in place.
  const base = `<base${origin ? ` href="${origin}/"` : ""} target="_blank">`;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  // Without <head>, insert <base> after <!doctype> so the page stays in standards mode.
  const at =
    head === null
      ? (/^\s*<!doctype[^>]*>/i.exec(html)?.[0].length ?? 0)
      : head.index + head[0].length;
  const escaped = (html.slice(0, at) + base + html.slice(at))
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;");
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy(origin, inert)}"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><body style="margin:0"><iframe sandbox="${inert ? "" : "allow-scripts"}" referrerpolicy="no-referrer" srcdoc="${escaped}" style="display:block;width:100%;height:100dvh;border:0"></iframe>`;
}
