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

const policy = [
  "default-src 'none'",
  `script-src 'unsafe-inline' ${SCRIPT_HOSTS.join(" ")}`,
  `style-src 'unsafe-inline' ${STYLE_HOSTS.join(" ")}`,
  `font-src data: ${FONT_HOSTS.join(" ")}`,
  "img-src data: blob:",
  "media-src data: blob:",
  "worker-src blob:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/**
 * A document for a sandboxed frame's `srcdoc` that shows an untrusted artifact page. The page sits
 * in a second sandboxed frame so it inherits this policy and can reach no host outside it.
 */
export function providerArtifactDocument(html: string) {
  // Sends link clicks to a new window, which the sandbox refuses: a link followed in place would
  // swap the page for a navigation this policy blocks.
  const page = html.replace(/<head(\s[^>]*)?>/i, (head) => `${head}<base target="_blank">`);
  const escaped = page.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><body style="margin:0"><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escaped}" style="display:block;width:100%;height:100dvh;border:0"></iframe>`;
}
