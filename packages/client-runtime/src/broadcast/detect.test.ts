import { expect, it } from "vite-plus/test";

import { BROADCAST_GROUPS, broadcastPackTypes, type BroadcastTypeId } from "./catalog.ts";
import { createBroadcastDetector, createNameMemory, type BroadcastScan } from "./detect.ts";

const all = new Set(BROADCAST_GROUPS.flatMap((group) => group.types.map((type) => type.id)));
const basic = broadcastPackTypes(["basic"]);
const fakeKey = "ghp_" + "fake".repeat(4);

it.each([
  ["api_key", fakeKey, "ghp_demo"],
  ["secret", "password = 'Fake!7fox'", "the password field is empty"],
  ["private_key", "eyJfake00.eyJfake00.fake0000", "eyJfake00.eyJfake00"],
  ["conn", "postgres://fake:demo@db.invalid/test", "https://db.invalid/test"],
  ["name", "Name: Renée Example", "name: string"],
  ["email", "a+test@example.invalid", "a+test@localhost"],
  ["phone", "+1 (202) 555-0123", "202-555-012"],
  ["address", "12 Imaginary Street", "12 Imaginary Lines"],
  ["sin", "130 692 544", "130 692 545"],
  ["ssn", "123-45-6789", "000-00-0000"],
  ["licence", "DL# A123456", "DL# A"],
  ["passport", "Passport no. X1234567", "Passport no. pending"],
  ["other_id", "employeeId: E-12345", "employeeId: integer"],
  ["dob", "Date of birth 1990-04-25", "Updated 1990-04-25"],
  ["traits", "Religion: fictional", "religion: string"],
  ["vehicle", "Plate: ABC 123", "Plate: ABC"],
  ["health_card", "OHIP 1111-222-333", "OHIP status: enabled"],
  ["mrn", "MRN # 00112233", "Version: 00112233"],
  ["health_plan", "policy_id = PLAN1234", "policy_id = PLAN"],
  ["health_info", "Diagnosis: demo condition", "diagnosis: undefined"],
  ["card", "4242 4242 4242 4242", "4242 4242 4242 4243"],
  ["card_sec", "CVV: 123", "CVV: 12345"],
  ["bank", "GB82 WEST 1234 5698 7654 32", "GB82 WEST 1234 5698 7654 33"],
  ["fin_detail", "salary: 72000", "salary: number"],
  ["amounts", "€42.00", "42ms"],
  ["ip", "2001:db8::1", "12:34"],
  ["host", "db-01.corp.internal", "config.project.local.host"],
  ["cloud", "vpc-1234abcd", "vpc-1234abcz"],
  ["device", "00:11:22:33:44:55", "00:11:22:33:44"],
  ["location", "45.0000, -75.0000", "45, -75"],
  ["business", "Client: Example Industries", "client: http.request()"],
  ["marking", "PROTECTED B", "PROTECTED VARIABLE"],
] satisfies [BroadcastTypeId, string, string][])(
  "recognizes %s in isolation",
  (type, positive, negative) => {
    const detect = createBroadcastDetector(new Set([type]), []);
    expect(detect(positive)).toHaveLength(1);
    expect(detect(negative)).toEqual([]);
  },
);

it("retains Basic masks, including loopback and legacy matches in code", () => {
  const detect = createBroadcastDetector(basic, []);
  const values = [
    "127.0.0.1",
    "0.0.0.0",
    "::1",
    "a@example.invalid",
    fakeKey,
    "Bearer ABCDEF",
    "token: string",
    "US$1,200",
    "12.50 USD",
  ];
  const text = values.join(" | ");
  expect(detect(text).map(([s, e]) => text.slice(s, e))).toEqual(values);
});

it("masks provider tokens without a label and preserves punctuation inside quoted secrets", () => {
  const detect = createBroadcastDetector(new Set(["api_key", "secret"]), []);
  const suffix = "FAKE".repeat(4);
  const keys = ["ASIA", "AIza", "glpat-", "xoxb-", "whsec_", "pypi-", "npm_", "hf_", "sk-ant-"].map(
    (prefix) => prefix + suffix,
  );
  keys.push(
    "SK" + "0".repeat(32),
    "SG." + suffix + "." + suffix.repeat(2),
    "A".repeat(75) + "AZDO" + "0".repeat(5),
  );
  const text = keys.join(" ") + ' password = "fictional #!&? word"';
  expect(detect(text).map(([s, e]) => text.slice(s, e))).toEqual([
    ...keys,
    'password = "fictional #!&? word',
  ]);
});

it("keeps card numbers, cardholder details and phone numbers independent", () => {
  const text = "Cardholder: Sam Example, 202-555-0123, 4242 4242 4242 4242, expiry: 01/29";
  const card = createBroadcastDetector(new Set(["card"]), []);
  const details = createBroadcastDetector(new Set(["card_sec"]), []);
  expect(card(text).map(([s, e]) => text.slice(s, e))).toEqual(["4242 4242 4242 4242"]);
  expect(details(text).map(([s, e]) => text.slice(s, e))).toEqual(["Sam Example", "01/29"]);
  expect(details("Name on card: Sam Example")).toEqual([[14, 25]]);
  expect(details("Sam Example", { label: "Cardholder name" })).toEqual([[0, 11]]);
  expect(card("4242424242424242 04/29")).toEqual([[0, 16]]);
  expect(details("creditcardHolder: Sam Example")).toEqual([[18, 29]]);
});

it("stops at the next key even if its type is disabled", () => {
  const detect = createBroadcastDetector(new Set(["health_info"]), []);
  expect(detect("Diagnosis: pain, DOB: 1990-01-01")).toEqual([[11, 15]]);
});

it.each([
  '{"mrn":"001122","notes":"003344"}',
  'MRN,notes\n001122,"example, 003344"',
  'notes,MRN\n"example, 003344",001122',
  "notes\tMRN\n003344\t001122",
  "| Notes | MRN |\n|:---|---:|\n| 003344 | 001122 |",
  "Notes    MRN\n003344   001122",
  "INSERT INTO patients (notes, mrn) VALUES ('Smith, Jane', '001122'), ('003344',NULL);",
])("uses only the labelled column in %s", (text) => {
  const detect = createBroadcastDetector(new Set(["mrn"]), []);
  const start = text.indexOf("001122");
  expect(detect(text)).toEqual([[start, start + 6]]);
});

it("hides streamed private keys through their footer or the end of the buffer", () => {
  const detect = createBroadcastDetector(new Set(["private_key"]), []);
  const start = ["-----BEGIN", "PRIVATE KEY-----\nnot a key\n"].join(" ");
  const key = start + "-----END PRIVATE KEY-----";
  expect(detect(start)).toEqual([[0, start.length]]);
  expect(detect(key + "\nother")).toEqual([[0, key.length]]);
});

it("masks a key's body when its lines are read one at a time", () => {
  const detect = createBroadcastDetector(new Set(["private_key"]), []);
  expect(detect("  " + "FAKEfake0000+/AA".repeat(4))).toHaveLength(1);
  expect(detect("0123456789abcdef".repeat(4))).toEqual([]);
});

it("hides labeled passwords without the Basic pack and matches that start on the next line", () => {
  const hidden = (types: typeof all, text: string) =>
    createBroadcastDetector(types, [])(text).map(([s, e]) => text.slice(s, e));
  const developer = broadcastPackTypes(["developer"]);
  expect(hidden(developer, "password=correcthorsebatterystaple")).toEqual([
    "password=correcthorsebatterystaple",
  ]);
  expect(hidden(basic, "token:\nabcdef@example.invalid")).toEqual([
    "token:\nabcdef@example.invalid",
  ]);
});

it("escapes names, prefers longer phrases and respects Unicode word boundaries", () => {
  const detect = createBroadcastDetector(new Set(), ["", "   ", "c++", "c++ lab", "Été", "a.b"]);
  const text = "C++\n  LAB, Étés αété 𝒜été été3 _été été́ ÉTÉ a.b axb";
  expect(detect(text).map(([s, e]) => text.slice(s, e))).toEqual(["C++\n  LAB", "ÉTÉ", "a.b"]);
});

it("merges touching and overlapping ranges in text order", () => {
  const detect = createBroadcastDetector(basic, ["example.invalid", "Joe"]);
  expect(detect("Joe$10 a@example.invalid")).toEqual([
    [0, 6],
    [7, 24],
  ]);
});

it("reaches the end of long unfinished input and coalesces adjacent matches", () => {
  const detect = createBroadcastDetector(all, ["example customer"]);
  for (const piece of ["a", "1", " ", "=", ":", "|", ",", "-----BEGIN", "a.", "MRN: "]) {
    const text = piece.repeat(100_000 / piece.length);
    const ranges = detect(text + " 127.0.0.1");
    expect(ranges.length).toBeLessThanOrEqual(2);
    expect(ranges.at(-1)).toEqual([text.length + 1, text.length + 10]);
  }
});

it("hides a labelled full name wherever it appears next, but not single words or headings", () => {
  const packs = createBroadcastDetector(broadcastPackTypes(["pci", "cui"]), []);
  const memory = createNameMemory(packs);
  const hidden = (text: string, previous?: BroadcastScan) =>
    memory.find(text, undefined, previous).ranges.map(([s, e]) => text.slice(s, e));
  expect(hidden("Ann Lee paid Blue Heron Ltd.")).toEqual([]);
  const typing = memory.find("Cardholder: Ann Le");
  expect(hidden("Cardholder: Ann Lee", typing)).toEqual(["Ann Lee"]);
  expect(hidden("Client: Blue Heron Ltd")).toEqual(["Blue Heron Ltd"]);
  expect(hidden("Client: Chrome")).toEqual(["Chrome"]);
  expect(hidden("ANN LEE paid Blue Heron Ltd in Chrome. Ann Le")).toEqual([
    "ANN LEE",
    "Blue Heron Ltd",
  ]);
  expect(hidden("Cardholder     Card number          CVV")).toEqual([]);
});

it.each([
  ["token:", "abcdef@example.invalid"],
  ["Blue", "Heron"],
  ["-----BEGIN PRIVATE KEY-----\nabc", "def\n-----END PRIVATE KEY-----"],
  ["INSERT INTO people (name, mrn)", "VALUES ('Ann Lee', '4455667')"],
])("finds the same in a streamed text as in a whole one when it spans a blank line: %s", (a, b) => {
  const detect = createBroadcastDetector(all, ["Blue Heron"]);
  const memory = createNameMemory(detect);
  const filler = "The quick brown fox jumps over the lazy dog. ".repeat(10);
  const text = `${filler}\n\n${filler}${a}\n\n${b} ${filler}\n\nSee 192.0.2.1`;
  let scan: BroadcastScan | undefined;
  for (let end = 0; end <= text.length; end++)
    scan = memory.find(text.slice(0, end), undefined, scan);
  expect(scan!.parts.length).toBeGreaterThan(1);
  expect(scan!.ranges).toEqual(detect(text));
  expect(scan!.ranges.length).toBeGreaterThan(1);
});

it("reads a table row with the heading above it, without joining other values to that heading", () => {
  const detect = createBroadcastDetector(broadcastPackTypes(["basic", "pci"]), []);
  const row = "Ann Lee  4242 4242 4242 4242  737";
  expect(detect(row, { above: "Cardholder  Card number  CVV" })).toEqual([
    [0, 7],
    [9, 28],
    [30, 33],
  ]);
  expect(detect("abcdefgh", { above: "token:" })).toEqual([]);
});
