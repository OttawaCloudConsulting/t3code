import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  defaultTreeAdapter,
  type DefaultTreeAdapterTypes,
  html as htmlSpec,
  parse,
  parseFragment,
  serialize,
  serializeOuter,
} from "parse5";

export interface ClaudeArtifactFile {
  readonly type: string;
  readonly bytes: Uint8Array;
}

type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;

const isElement = (node: ChildNode): node is Element => "tagName" in node;

function descendants(node: ParentNode): Array<Element> {
  const found: Array<Element> = [];
  const visit = (parent: ParentNode) => {
    for (const child of parent.childNodes) {
      if (!isElement(child)) continue;
      found.push(child);
      visit("content" in child ? child.content : child);
    }
  };
  visit(node);
  return found;
}

const MEDIA_TYPE = /^[\w.+-]+\/[\w.+-]+$/;

export function claudeArtifactDataUrl(file: ClaudeArtifactFile): string {
  const type = MEDIA_TYPE.test(file.type) ? file.type : "application/octet-stream";
  return `data:${type};base64,${Buffer.from(file.bytes).toString("base64")}`;
}

const utf8 = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const textFile = (type: string, text: string) =>
  claudeArtifactDataUrl({ type, bytes: new TextEncoder().encode(text) });

const CSS_REFERENCE =
  /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s"']+))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/gi;

/** Swaps each address a stylesheet names for what `resolve` gives; the rest stays as written. */
function rewriteCss(css: string, resolve: (reference: string) => string | undefined): string {
  return css.replace(CSS_REFERENCE, (match, double, single, bare, importDouble, importSingle) => {
    const imported: string | undefined = importDouble ?? importSingle;
    const data = resolve(imported ?? double ?? single ?? bare);
    if (data === undefined) return match;
    return imported === undefined ? `url("${data}")` : `@import "${data}"`;
  });
}

// A path a module imports: `from "./a.js"`, `import "./a.js"` or `import("./a.js")`.
const MODULE_SPECIFIER = /(\bfrom\s*|\bimport\s*\(?\s*)(["'])(\.{0,2}\/[^"'\s]*)\2/g;
const FRAMES = new Set(["iframe", "frame", "embed", "object"]);
// Followed or pointed at, not loaded: their addresses stay as written.
const NOT_LOADED = new Set(["a", "area", "base", "use"]);
const ADDRESSES = new Set(["src", "href", "poster", "data"]);

/**
 * Runs first in a bundled page. Scripts reach the page's own files by address: `fetch`, an
 * element made later, a module import. Each address is answered from the files carried here,
 * keyed by URL path and held as base64, so nothing in them can end the script.
 */
const loader = (origin: string, files: Record<string, string>) =>
  `(() => {
  const origin = ${JSON.stringify(origin)};
  const files = ${JSON.stringify(files)};
  const own = (address) => {
    try {
      const url = new URL(address, document.baseURI);
      return url.origin === origin ? files[url.pathname] : undefined;
    } catch {
      return undefined;
    }
  };
  const modules = Object.entries(files).filter(([, data]) => data.startsWith("data:text/javascript;"));
  const map = document.createElement("script");
  map.type = "importmap";
  map.textContent = JSON.stringify({ imports: Object.fromEntries(modules.map(([path, data]) => [origin + path, data])) });
  document.currentScript.after(map);
  const load = window.fetch;
  window.fetch = (input, init) => {
    const data = own(input instanceof Request ? input.url : String(input));
    if (data === undefined) return load(input, init);
    const bytes = Uint8Array.from(atob(data.slice(data.indexOf(",") + 1)), (char) => char.charCodeAt(0));
    return Promise.resolve(new Response(bytes, { headers: { "content-type": data.slice(5, data.indexOf(";")) } }));
  };
  addEventListener("error", (event) => {
    const element = event.target;
    if (!(element instanceof Element)) return;
    const name = element.hasAttribute("src") ? "src" : "href";
    const data = own(element.getAttribute(name) ?? "");
    if (data === undefined) return;
    event.stopImmediatePropagation();
    if (element.localName !== "script") return element.setAttribute(name, data);
    const again = document.createElement("script");
    for (const attribute of element.attributes) again.setAttribute(attribute.name, attribute.value);
    again.src = data;
    element.replaceWith(again);
  }, true);
})();`;

// A file is carried once for each place that names it, and a stylesheet carries what it
// imports, so a few small files can name each other into a page of any size. The largest
// page read (4 MiB) fits when a stylesheet names every byte of it.
const MAX_CARRIED_CHARS = 32 * 1024 * 1024;

/**
 * One document that holds a page and its own files, for a frame that can load nothing from the
 * page's address. A page that frames one of its own documents needs claude.ai.
 */
export function claudeArtifactPage(input: {
  /** Where claude.ai serves the page: its files' paths resolve against it. */
  readonly origin: string;
  readonly files: ReadonlyMap<string, ClaudeArtifactFile>;
}):
  | { readonly kind: "document"; readonly html: string }
  | { readonly kind: "external"; readonly reason: "files" | "size" } {
  const root = `${input.origin}/`;
  const index = input.files.get("index.html");
  if (index === undefined) return { kind: "external", reason: "files" };

  const byPath = new Map<string, ClaudeArtifactFile>();
  for (const [path, file] of input.files) {
    if (!URL.canParse(path, root)) continue;
    const url = new URL(path, root);
    if (url.origin === input.origin && url.search === "" && url.hash === "") {
      byPath.set(url.pathname, file);
    }
  }
  const pathOf = (reference: string, base: string) => {
    if (!URL.canParse(reference, base)) return undefined;
    const url = new URL(reference, base);
    return url.origin === input.origin && byPath.has(url.pathname) ? url.pathname : undefined;
  };

  // Undefined while a stylesheet is being made, so one that imports itself ends there.
  const made = new Map<string, string | undefined>();
  let room = MAX_CARRIED_CHARS;
  const data = (pathname: string): string | undefined => {
    const url = make(pathname);
    if (url !== undefined) room -= url.length;
    return room < 0 ? undefined : url;
  };
  const make = (pathname: string): string | undefined => {
    if (made.has(pathname)) return made.get(pathname);
    made.set(pathname, undefined);
    const file = byPath.get(pathname);
    if (file === undefined) return undefined;
    const address = input.origin + pathname;
    const from = (reference: string) => {
      const target = pathOf(reference, address);
      return target === undefined ? undefined : data(target);
    };
    const url =
      file.type === "text/css" || pathname.endsWith(".css")
        ? textFile("text/css", rewriteCss(utf8(file.bytes), from))
        : /javascript|ecmascript/.test(file.type) || /\.m?js$/.test(pathname)
          ? // A module loaded from a `data:` address has no folder, so its imports name the
            // address the page's import map knows.
            textFile(
              "text/javascript",
              utf8(file.bytes)
                .replace(MODULE_SPECIFIER, (match, lead, quote, specifier) => {
                  const target = pathOf(specifier, address);
                  return target === undefined
                    ? match
                    : `${lead}${quote}${input.origin}${target}${quote}`;
                })
                .replace(/\bimport\.meta\.url\b/g, JSON.stringify(address)),
            )
          : claudeArtifactDataUrl(file);
    made.set(pathname, url);
    return url;
  };
  const fromPage = (reference: string) => {
    const target = pathOf(reference, root);
    return target === undefined ? undefined : data(target);
  };

  const document = parse(utf8(index.bytes));
  for (const element of descendants(document)) {
    if (NOT_LOADED.has(element.tagName)) continue;
    for (const attribute of element.attrs) {
      if (attribute.name === "style") {
        attribute.value = rewriteCss(attribute.value, fromPage);
      } else if (attribute.name === "srcset" || attribute.name === "imagesrcset") {
        attribute.value = attribute.value
          .split(",")
          .map((candidate) => {
            const [address = "", ...descriptor] = candidate.trim().split(/\s+/);
            return [fromPage(address) ?? address, ...descriptor].join(" ");
          })
          .join(", ");
      } else if (ADDRESSES.has(attribute.name)) {
        const own = fromPage(attribute.value);
        if (own === undefined) continue;
        if (FRAMES.has(element.tagName)) return { kind: "external", reason: "files" };
        attribute.value = own;
      }
    }
    if (element.tagName !== "style") continue;
    for (const child of element.childNodes) {
      if ("value" in child) child.value = rewriteCss(child.value, fromPage);
    }
  }

  const files: Record<string, string> = {};
  for (const pathname of byPath.keys()) {
    const url = pathname === "/index.html" ? undefined : data(pathname);
    if (url !== undefined) files[pathname] = url;
  }
  const head = descendants(document).find((element) => element.tagName === "head");
  if (head !== undefined && Object.keys(files).length > 0) {
    const script = defaultTreeAdapter.createElement("script", htmlSpec.NS.HTML, []);
    defaultTreeAdapter.insertText(script, loader(input.origin, files));
    script.parentNode = head;
    head.childNodes.unshift(script);
  }
  return room < 0
    ? { kind: "external", reason: "size" }
    : { kind: "document", html: serialize(document) };
}

const DeckIndex = Schema.fromJsonString(
  Schema.Struct({
    format: Schema.optional(Schema.Unknown),
    order: Schema.optional(Schema.Array(Schema.String)),
    size: Schema.optional(Schema.String),
    faces: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeDeckIndex = Schema.decodeUnknownOption(DeckIndex);
const DeckFontFile = Schema.Struct({
  src: Schema.String,
  weight: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  style: Schema.optional(Schema.String),
  stretch: Schema.optional(Schema.Number),
});
const decodeDeckFace = Schema.decodeUnknownOption(
  Schema.Struct({
    family: Schema.String,
    href: Schema.optional(Schema.String),
    src: Schema.optional(Schema.String),
    files: Schema.optional(Schema.Array(DeckFontFile)),
  }),
);

const FONT_FAMILY = /^[A-Za-z][A-Za-z0-9 _-]{0,39}$/;
const FONT_WEIGHT = /^\d{1,4}( \d{1,4})?$/;
const GOOGLE_FONTS = "https://fonts.googleapis.com/css2?";
const attribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

/** A deck names an uploaded file as `/_blob/<id>` and a design system's as `project/ds/<path>`. */
const assetName = (reference: string) => reference.replace(/^\//, "");

/** Slides are 1080 on the shorter side; `size` is `width:height`, 16:9 when absent or odd. */
function slideSize(size: string | undefined) {
  const match = /^(\d{1,4}):(\d{1,4})$/.exec(size ?? "");
  const wide = Number(match?.[1] ?? 16);
  const tall = Number(match?.[2] ?? 9);
  const [w, h] =
    wide > 0 && tall > 0 && wide <= tall * 3 && tall <= wide * 3 ? [wide, tall] : [16, 9];
  return w >= h
    ? { width: Math.round((1080 * w) / h), height: 1080 }
    : { width: 1080, height: Math.round((1080 * h) / w) };
}

// The Slides type's own recipe for a preview without its editor. The last rule stands in for
// its paint order: a slide's later children draw over earlier ones, pinned or not, and a pinned
// box sits in the box that holds it.
const slidesCss = (size: { readonly width: number; readonly height: number }) => `
* { margin: 0 }
html { background: #e7e5e0 }
body { font: 32px/1.2 sans-serif; display: grid; gap: 12px; padding: 12px }
t3-slide { display: block; container-type: inline-size; aspect-ratio: ${size.width} / ${size.height}; overflow: hidden; border-radius: 6px; box-shadow: 0 0 0 1px #0002 }
t3-stage { display: block; width: ${size.width}px; height: ${size.height}px; transform-origin: 0 0; transform: scale(tan(atan2(100cqw, ${size.width}px))) }
t3-stage > section { width: ${size.width}px !important; height: ${size.height}px !important; overflow: hidden !important; box-sizing: border-box !important; position: relative; isolation: isolate }
aside, noscript { display: none !important }
h1 { font-size: 96px; font-weight: 600 }
h2 { font-size: 64px; font-weight: 600 }
h3 { font-size: 44px; font-weight: 600 }
p, li, h1, h2, h3, td, th { overflow-wrap: break-word; text-wrap: pretty }
table { width: 100%; border-collapse: separate; border-spacing: 0; border: solid #0003; border-width: 2px 0 0 2px }
th, td { padding: .35em .6em; text-align: left; border: solid #0003; border-width: 0 2px 2px 0 }
x-shape, x-icon, x-embed { display: block }
x-embed { background: #8884 !important }
section > :where(*), section :where(div) { position: relative }
`;
// Every slide shows at once, so each animation jumps to its end: none plays, and none repeats.
const STILL_CSS = `
*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important; animation-iteration-count: 1 !important; transition: none !important }
@media (prefers-color-scheme: dark) { html { background: #1b1b1a } }
`;

/**
 * A deck made from the Slides type as one still document: every slide in order, drawn from its
 * HTML and the deck's stylesheet with no script. Undefined for a deck this cannot draw: one
 * without the shared stylesheet format keeps its layout in the editor.
 */
export function claudeSlidesDocument(input: {
  readonly index: string;
  readonly css: string;
  /** Slide id to its file's text. */
  readonly slides: ReadonlyMap<string, string>;
  /** An uploaded file as `_blob/<id>`, or a design system's as `project/ds/<path>`, to its `data:` URL. */
  readonly assets: ReadonlyMap<string, string>;
}): string | undefined {
  const index = Option.getOrUndefined(decodeDeckIndex(input.index));
  if (index === undefined || index.format === undefined) return undefined;
  const asset = (reference: string) => input.assets.get(assetName(reference));

  const links: Array<string> = [];
  const faces: Array<string> = [];
  for (const entry of Object.values(index.faces ?? {})) {
    const face = Option.getOrUndefined(decodeDeckFace(entry));
    if (face === undefined || !FONT_FAMILY.test(face.family)) continue;
    if (face.href !== undefined) {
      if (face.href.startsWith(GOOGLE_FONTS) && face.href.length <= 1024) {
        links.push(`<link rel="stylesheet" href="${attribute(face.href)}">`);
      }
      continue;
    }
    for (const file of face.files ?? (face.src === undefined ? [] : [{ src: face.src }])) {
      const data = asset(file.src);
      if (data === undefined) continue;
      const weight = String(file.weight ?? "");
      faces.push(
        `@font-face { font-family: "${face.family}"; src: url("${data}")` +
          (FONT_WEIGHT.test(weight) ? `; font-weight: ${weight}` : "") +
          (file.style === "italic" || file.style === "oblique"
            ? `; font-style: ${file.style}`
            : "") +
          (file.stretch !== undefined && file.stretch >= 50 && file.stretch <= 200
            ? `; font-stretch: ${file.stretch}%`
            : "") +
          " }",
      );
    }
  }

  const ordered = (index.order ?? []).filter((id) => input.slides.has(id));
  // A slide file the order leaves out still shows, last.
  const ids = [...new Set([...ordered, ...[...input.slides.keys()].toSorted()])];
  const slides: Array<string> = [];
  for (const id of ids) {
    const section = parseFragment(input.slides.get(id) ?? "").childNodes.find(
      (node): node is Element => isElement(node) && node.tagName === "section",
    );
    // `hidden` is a slide its author skipped; `data-flat` one whose layout only the editor knows.
    if (section === undefined) continue;
    if (section.attrs.some((entry) => entry.name === "hidden" || entry.name === "data-flat")) {
      continue;
    }
    for (const element of [section, ...descendants(section)]) {
      if (element.tagName === "script" && element.parentNode !== null) {
        element.parentNode.childNodes = element.parentNode.childNodes.filter(
          (child) => child !== element,
        );
        continue;
      }
      // A live embed is a page of its own, which nothing runs here.
      if (element.tagName === "x-embed") element.childNodes = [];
      for (const entry of element.attrs) {
        if (entry.name === "class") {
          // A click step shows as it does once clicked.
          const names = entry.value.split(/\s+/);
          if (names.includes("fragment") && !names.includes("visible")) entry.value += " visible";
        } else if (entry.name === "style") {
          entry.value = rewriteCss(entry.value, asset);
        } else if (entry.name === "src" || entry.name === "poster") {
          entry.value = asset(entry.value) ?? entry.value;
        }
      }
    }
    slides.push(`<t3-slide><t3-stage>${serializeOuter(section)}</t3-stage></t3-slide>`);
  }

  const style = (css: string) => `<style>${css.replace(/<\/(style)/gi, "<\\/$1")}</style>`;
  return (
    `<!doctype html><html><head><meta charset="utf-8">${links.join("")}` +
    style(slidesCss(slideSize(index.size))) +
    style(rewriteCss(input.css, asset)) +
    style(faces.join("\n") + STILL_CSS) +
    `</head><body>${slides.join("")}</body></html>`
  );
}
