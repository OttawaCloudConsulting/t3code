import { describe, expect, it } from "vite-plus/test";

import {
  type ClaudeArtifactFile,
  claudeArtifactPage,
  claudeSlidesDocument,
} from "./ClaudeArtifactPage.ts";

const ORIGIN = "https://11111111-1111-4111-8111-111111111111.frame.claudeusercontent.com";
const file = (type: string, text: string): ClaudeArtifactFile => ({
  type,
  bytes: new TextEncoder().encode(text),
});
const data = (type: string, text: string) =>
  `data:${type};base64,${Buffer.from(text).toString("base64")}`;
const built = (files: Record<string, ClaudeArtifactFile>) =>
  claudeArtifactPage({ origin: ORIGIN, files: new Map(Object.entries(files)) });
const page = (files: Record<string, ClaudeArtifactFile>) => {
  const result = built(files);
  return result.kind === "document" ? result.html : undefined;
};
const fromData = (url: string) => Buffer.from(url.slice(url.indexOf(",") + 1), "base64").toString();

describe("claudeArtifactPage", () => {
  it("inlines own assets across HTML, CSS, srcset, and leaves external URLs and links intact", () => {
    const html = page({
      "index.html": file(
        "text/html",
        '<!DOCTYPE html><html><head><link rel="stylesheet" href="css/site.css">' +
          '<script defer src="/js/app.js"></script></head><body style="background:url(img/dot.png)">' +
          '<img src="./img/dot.png" srcset="img/dot.png 1x, img/big.png 2x">' +
          '<img src="https://example.com/a.png"><a href="css/site.css">css</a></body></html>',
      ),
      "css/site.css": file("text/css", '.a{background:url("../img/dot.png")} .b{color:red}'),
      "js/app.js": file("text/javascript", "run()"),
      "img/dot.png": file("image/png", "PNG"),
    });
    const png = data("image/png", "PNG");
    const css = data("text/css", `.a{background:url("${png}")} .b{color:red}`);
    expect(html).toContain(`<link rel="stylesheet" href="${css}">`);
    expect(html).toContain(`<script defer="" src="${data("text/javascript", "run()")}"></script>`);
    expect(html).toContain(`<body style="background:url(&quot;${png}&quot;)">`);
    expect(html).toContain(`<img src="${png}" srcset="${png} 1x, img/big.png 2x">`);
    expect(html).toContain('<img src="https://example.com/a.png"><a href="css/site.css">');
  });

  it("rewrites relative module specifiers and import.meta.url, and prepends a safe loader", () => {
    const html = page({
      "index.html": file("text/html", '<script type="module" src="js/app.js"></script>'),
      "js/app.js": file(
        "text/javascript",
        'import{a}from"./util.js";import "../js/util.js";import x from "https://unpkg.com/x";' +
          'const lazy=()=>import("./util.js");fetch(new URL("../data.json",import.meta.url));',
      ),
      "js/util.js": file("text/javascript", "export const a = 1;"),
    });
    const mod = /<script type="module" src="(data:text\/javascript;base64,[^"]+)">/.exec(
      html ?? "",
    )?.[1];
    expect(fromData(mod ?? "")).toBe(
      `import{a}from"${ORIGIN}/js/util.js";import "${ORIGIN}/js/util.js";import x from "https://unpkg.com/x";` +
        `const lazy=()=>import("${ORIGIN}/js/util.js");fetch(new URL("../data.json","${ORIGIN}/js/app.js"));`,
    );

    const withLoader = page({
      "index.html": file("text/html", "<head><title>t</title></head><body>hi"),
      "data/a.json": file("application/json", '{"a":"</script><script>alert(1)"}'),
    });
    expect(withLoader).toMatch(/^<html><head><script>\(\(\) => \{/);
    expect(withLoader).toContain(
      `const files = {"/data/a.json":"${data("application/json", '{"a":"</script><script>alert(1)"}')}"};`,
    );
    expect(withLoader?.match(/<script/g)).toHaveLength(1);
  });

  it("falls back to external on self-framing pages, missing index, and expanding CSS @import chains", () => {
    expect(
      built({
        "index.html": file("text/html", '<iframe src="inner.html"></iframe>'),
        "inner.html": file("text/html", "<p>inner</p>"),
      }),
    ).toEqual({ kind: "external", reason: "files" });
    expect(built({ "other.html": file("text/html", "<p>no index</p>") })).toEqual({
      kind: "external",
      reason: "files",
    });
    const sheets = Array.from({ length: 30 }, (_, at) => [
      `${at}.css`,
      file("text/css", `@import "${at + 1}.css";@import "${at + 1}.css";`),
    ]);
    expect(
      built({
        "index.html": file("text/html", '<link rel="stylesheet" href="0.css">'),
        ...Object.fromEntries(sheets),
        "30.css": file("text/css", "a{color:red}"),
      }),
    ).toEqual({ kind: "external", reason: "size" });
  });
});

describe("claudeSlidesDocument", () => {
  const index = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ v: 5, format: { v: 1 }, order: ["b", "a", "gone"], ...extra });
  const deck = (
    slides: Record<string, string>,
    extra: { index?: string; css?: string; assets?: Record<string, string> } = {},
  ) =>
    claudeSlidesDocument({
      index: extra.index ?? index(),
      css: extra.css ?? "",
      slides: new Map(Object.entries(slides)),
      assets: new Map(Object.entries(extra.assets ?? {})),
    });
  const body = (html: string | undefined) => html?.slice(html.indexOf("<body>")) ?? "";

  it("orders, isolates, strips scripts/embeds/skipped slides, and inlines assets", () => {
    expect(
      body(
        deck({
          a: '<section id="a"><div><p>A</section>',
          b: '<section id="b"><h1>B</h1></section><p>after</p>',
          z: '<section id="z">Z</section>',
        }),
      ),
    ).toBe(
      '<body><t3-slide><t3-stage><section id="b"><h1>B</h1></section></t3-stage></t3-slide>' +
        '<t3-slide><t3-stage><section id="a"><div><p>A</p></div></section></t3-stage></t3-slide>' +
        '<t3-slide><t3-stage><section id="z">Z</section></t3-stage></t3-slide></body></html>',
    );
    expect(
      body(
        deck(
          {
            a: '<section id="a"><p class="note fragment">step</p><p class="fragment visible">seen</p><x-embed style="left:0"><script>x()</script><p>live</p></x-embed><script>y()</script><img src="/_blob/abc"><img src="/_blob/missing"><div style="background:url(/_blob/abc)"></div></section>',
            b: '<section id="b" hidden>skipped</section>',
            c: '<section id="c" data-flat>flat</section>',
          },
          { assets: { "_blob/abc": "data:image/png;base64,AA==" } },
        ),
      ),
    ).toBe(
      '<body><t3-slide><t3-stage><section id="a"><p class="note fragment visible">step</p><p class="fragment visible">seen</p><x-embed style="left:0"></x-embed><img src="data:image/png;base64,AA=="><img src="/_blob/missing"><div style="background:url(&quot;data:image/png;base64,AA==&quot;)"></div></section></t3-stage></t3-slide></body></html>',
    );
  });

  it("sizes slides, validates fonts, escapes CSS, and rejects decks without format", () => {
    const html = deck(
      { a: '<section id="a"></section>' },
      {
        index: index({
          size: "4:3",
          faces: {
            inter: { family: "Inter", href: 'https://fonts.googleapis.com/css2?family=Inter&a="' },
            evil: { family: "Evil", href: "https://example.com/font.css" },
            brand: {
              family: "Brand Sans",
              src: "/_blob/f1",
              files: [{ src: "/_blob/f1", weight: "300 800", style: "italic" }],
            },
            broken: { family: 'x"; } body { display: none', src: "/_blob/f1" },
          },
        }),
        css: "h1{color:red}</style><p>escaped",
        assets: { "_blob/f1": "data:font/woff2;base64,AA==" },
      },
    );
    expect(html).toContain("t3-stage > section { width: 1440px !important; height: 1080px");
    expect(html?.match(/<link [^>]*>/g)).toEqual([
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter&amp;a=&quot;">',
    ]);
    expect(html?.match(/@font-face[^}]*}/g)).toEqual([
      '@font-face { font-family: "Brand Sans"; src: url("data:font/woff2;base64,AA=="); font-weight: 300 800; font-style: italic }',
    ]);
    expect(html).toContain("<style>h1{color:red}<\\/style><p>escaped</style>");
    expect(
      deck({ a: '<section id="a"></section>' }, { index: '{"v":4,"order":["a"]}' }),
    ).toBeUndefined();
    expect(deck({ a: '<section id="a"></section>' }, { index: "not json" })).toBeUndefined();
  });
});
