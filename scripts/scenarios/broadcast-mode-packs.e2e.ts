/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

const MESSAGE = [
  "Order for Name on card: Priya Example, card 4242 4242 4242 4242, CVV: 123.",
  "Patient MRN: 00482913, DOB: 1984-03-12, call 613-555-0142.",
  "Later, Priya Example confirmed by phone.",
  "Email priya@example.com about the Blue Heron rollout.",
  "The build took 42 seconds on version 1.24.3.",
].join("\n\n");

test(
  "Broadcast mode hides what the chosen packs cover",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo");
    const thread = await t3.thread({ project, title: "Packs", messages: [MESSAGE] });

    await t3.open("/settings/labs");
    await screen.getByRole("switch", "Broadcast mode").tap();
    await expect(screen.getByRole("checkbox", "Email addresses")).toBeDisabled();
    await screen.getByRole("checkbox", "PCI DSS").tap();
    await screen.getByRole("checkbox", "HIPAA").tap();
    await expect(screen.getByRole("checkbox", "Card numbers")).toBeDisabled();
    await app.screenshot("packs");
    await screen.getByRole("textbox", "Your client and project names").fill("Blue Heron");
    await app.screenshot("names");
    await screen.getByRole("checkbox", "Precise locations").tap();

    await t3.open(thread);
    await screen.getByRole("button").filter({ hasText: "Order for" }).tap();
    await expect(
      screen.getByText("The build took 42 seconds on version 1.24.3.", { exact: true }),
    ).toBeVisible();
    await app.screenshot("thread");
    const hidden = await browser.evaluate(() =>
      Array.from(CSS.highlights.get("broadcast") ?? [], (range) =>
        (range.startContainer.textContent ?? "").slice(range.startOffset, range.endOffset),
      ),
    );
    for (const value of [
      "Priya Example",
      "4242 4242 4242 4242",
      "123",
      "00482913",
      "1984-03-12",
      "613-555-0142",
      "priya@example.com",
      "Blue Heron",
    ])
      expect(hidden).toContain(value);
    // Only the label in the first line says that this is a name.
    const repeated = await browser.evaluate(() =>
      Array.from(CSS.highlights.get("broadcast") ?? []).some((range) =>
        range.startContainer.textContent?.startsWith("Later, Priya Example"),
      ),
    );
    expect(repeated).toBe(true);
    expect(hidden.join("\n")).not.toContain("1.24.3");
  },
);
