import { describe, expect, it } from "vite-plus/test";

import {
  type ClaudeArtifactFile,
  claudeArtifactPage,
  claudeSlidesDocument,
} from "./ClaudeArtifactPage.ts";

const ORIGIN = "https://9f10fd6c-b901-4dd2-9ca6-0fdf28117587.frame.claudeusercontent.com";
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
  it("carries each of the page's own files in the address that named it", () => {
    const dot = file("image/png", "PNG");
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
      "img/dot.png": dot,
    });
    const png = data("image/png", "PNG");
    const css = data("text/css", `.a{background:url("${png}")} .b{color:red}`);
    expect(html).toContain(`<link rel="stylesheet" href="${css}">`);
    expect(html).toContain(`<script defer="" src="${data("text/javascript", "run()")}"></script>`);
    expect(html).toContain(`<body style="background:url(&quot;${png}&quot;)">`);
    expect(html).toContain(`<img src="${png}" srcset="${png} 1x, img/big.png 2x">`);
    // What is not the page's own stays as written: another host, and a link to follow.
    expect(html).toContain('<img src="https://example.com/a.png"><a href="css/site.css">');
  });

  it("gives a module the address of each of the page's modules it imports", () => {
    const html = page({
      "index.html": file("text/html", '<script type="module" src="js/app.js"></script>'),
      "js/app.js": file(
        "text/javascript",
        'import{a}from"./util.js";import "../js/util.js";import x from "https://unpkg.com/x";' +
          'const lazy=()=>import("./util.js");fetch(new URL("../data.json",import.meta.url));',
      ),
      "js/util.js": file("text/javascript", "export const a = 1;"),
    });
    const module = /<script type="module" src="(data:text\/javascript;base64,[^"]+)">/.exec(
      html ?? "",
    )?.[1];
    expect(fromData(module ?? "")).toBe(
      `import{a}from"${ORIGIN}/js/util.js";import "${ORIGIN}/js/util.js";import x from "https://unpkg.com/x";` +
        `const lazy=()=>import("${ORIGIN}/js/util.js");fetch(new URL("../data.json","${ORIGIN}/js/app.js"));`,
    );
  });

  it("starts the page with a script that answers its own addresses from the files it carries", () => {
    const html = page({
      "index.html": file("text/html", "<head><title>t</title></head><body>hi"),
      "data/a.json": file("application/json", '{"a":"</script><script>alert(1)"}'),
    });
    expect(html).toMatch(/^<html><head><script>\(\(\) => \{/);
    expect(html).toContain(
      `const files = {"/data/a.json":"${data("application/json", '{"a":"</script><script>alert(1)"}')}"};`,
    );
    expect(html?.match(/<script/g)).toHaveLength(1);
  });

  it("leaves a page that frames one of its own documents to claude.ai", () => {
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
  });

  it("leaves a page whose small files name each other into a huge one to claude.ai", () => {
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

  it("shows the slides in the deck's order, then any it leaves out, each closed off from the next", () => {
    const html = deck({
      a: '<section id="a"><div><p>A</section>',
      b: '<section id="b"><h1>B</h1></section><p>after</p>',
      z: '<section id="z">Z</section>',
    });
    expect(body(html)).toBe(
      '<body><t3-slide><t3-stage><section id="b"><h1>B</h1></section></t3-stage></t3-slide>' +
        '<t3-slide><t3-stage><section id="a"><div><p>A</p></div></section></t3-stage></t3-slide>' +
        '<t3-slide><t3-stage><section id="z">Z</section></t3-stage></t3-slide></body></html>',
    );
  });

  it("leaves out skipped slides and what only the editor can run or lay out", () => {
    const html = deck(
      {
        a: '<section id="a"><p class="note fragment">step</p><p class="fragment visible">seen</p><x-embed style="left:0"><script>x()</script><p>live</p></x-embed><script>y()</script><img src="/_blob/abc"><img src="/_blob/missing"><div style="background:url(/_blob/abc)"></div></section>',
        b: '<section id="b" hidden>skipped</section>',
        c: '<section id="c" data-flat>flat</section>',
      },
      { assets: { "_blob/abc": "data:image/png;base64,AA==" } },
    );
    expect(body(html)).toBe(
      '<body><t3-slide><t3-stage><section id="a"><p class="note fragment visible">step</p><p class="fragment visible">seen</p><x-embed style="left:0"></x-embed><img src="data:image/png;base64,AA=="><img src="/_blob/missing"><div style="background:url(&quot;data:image/png;base64,AA==&quot;)"></div></section></t3-stage></t3-slide></body></html>',
    );
  });

  it("sizes slides from the deck and takes fonts only as the deck format allows them", () => {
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
  });

  it("leaves a deck without the shared stylesheet format to its editor", () => {
    expect(
      deck({ a: '<section id="a"></section>' }, { index: '{"v":4,"order":["a"]}' }),
    ).toBeUndefined();
    expect(deck({ a: '<section id="a"></section>' }, { index: "not json" })).toBeUndefined();
  });
});
