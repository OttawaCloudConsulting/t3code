import type { BroadcastTypeId } from "./catalog.ts";

type ValueSource = "bare" | "assignment" | "quoted" | "column";

export interface Field {
  /** Plain words, groups, `|`, `?` and `[ab]` only: `labels.ts` reads this as a word list. */
  readonly label: RegExp;
  readonly numbered?: boolean;
  /** The label counts only before a `:` or `=`, or as a column heading. */
  readonly labelled?: boolean;
  /** A full name found by this label is hidden wherever else it appears. */
  readonly repeats?: boolean;
  readonly value: RegExp;
  readonly quoted?: RegExp;
  readonly valid?: (value: string, source: ValueSource) => boolean;
}

/**
 * Where a pattern can begin. The detector reads a text once and tries a pattern only at these
 * places, so a place left out here is a secret left on screen.
 */
export interface Start {
  /** The match begins with one of these words, or has them after `back` more characters. */
  readonly words?: readonly string[];
  readonly back?: number;
  /**
   * It begins with groups of digits. Each group has one of the lengths given for it, and one of
   * the characters in `between` is between two groups.
   */
  readonly digits?: ReadonlyArray<number | readonly [min: number, max: number]>;
  readonly between?: string;
  /** What follows the last of those groups: one of these characters, or a space and a capital. */
  readonly next?: string;
  /** It begins with at least this many digits, with single spaces or hyphens between them. */
  readonly longNumber?: number;
  /** It begins with a letter and a digit, or with two capitals. */
  readonly pair?: "A9" | "AA";
  /** It begins with one of these characters. */
  readonly symbols?: string;
  /** Places the detector finds by looking back from a later character. */
  readonly special?:
    | "assignment"
    | "azure"
    | "domain"
    | "email"
    | "hex"
    | "ipv6"
    | "line"
    | "login"
    | "price"
    | "vehicle";
  /** It begins with a number that ends before one of these words, or before a currency symbol. */
  readonly unit?: { readonly words: readonly string[]; readonly symbols?: boolean };
}

export interface Pattern {
  readonly find: RegExp;
  readonly starts: readonly Start[];
}

interface Rule {
  readonly basic?: Pattern;
  readonly patterns?: readonly Pattern[];
  readonly valid?: (value: string) => boolean;
  readonly fields?: readonly Field[];
}

function luhn(value: string) {
  let sum = 0;
  let even = false;
  let first = -1;
  let same = true;
  for (let i = value.length - 1; i >= 0; i--) {
    const n = value.charCodeAt(i) - 48;
    if (n < 0 || n > 9) continue;
    if (first < 0) first = n;
    else if (n !== first) same = false;
    sum += even ? (n > 4 ? n * 2 - 9 : n * 2) : n;
    even = !even;
  }
  return !same && sum % 10 === 0;
}

function iban(value: string) {
  const compact = value.replaceAll(" ", "");
  if (compact.length < 15 || compact.length > 34) return false;
  let mod = 0;
  for (const char of compact.slice(4) + compact.slice(0, 4)) {
    const n = Number.parseInt(char, 36);
    mod = (mod * (n < 10 ? 10 : 100) + n) % 97;
  }
  return mod === 1;
}

const token = /^[\w+/~$!%#@*-][\w.+/~$!%#@*-]{4,511}={0,2}(?![\w(?.:={$-])/;
const quotedToken = /^[^\r\n"'\x60]{5,512}/;
const placeholders = new Set(
  "true false null undefined string number unknown required none redacted password secret token bearer basic".split(
    " ",
  ),
);
function literal(value: string, source: ValueSource) {
  if (value.length < 10 && placeholders.has(value.toLowerCase())) return false;
  if (/^(?:\$|--|0x[\da-f]+$|\d+e-?\d+$|[\w$]+\.[\w$.]+!?$)|[(){}]|=>|^[^a-z\d]+$/i.test(value))
    return false;
  if (source === "quoted" || source === "column") {
    return (value.length >= 6 || /\d/.test(value)) && !/\b[A-Z]+_[A-Z_]+ | --\w/.test(value);
  }
  if (source === "bare") return value.length >= 10 && /[a-z]/i.test(value) && /\d/.test(value);
  return /\p{L}/u.test(value) && (/\d|[+#@%~]/.test(value) || /.[!_-]./.test(value));
}

const id = /^(?:[A-Z]{1,5} )?[\dA-Z][\dA-Z/#_-]{1,31}(?: \d[\dA-Z-]{0,10}){0,3}(?!\w)/;
const hasDigits = (value: string) => /\d\D*\d\D*\d/.test(value);
const person =
  /^(?:(?:Mr|Mrs|Ms|Dr|Prof)\.? )?(?:(?:van|von|de|del|da) )?\p{Lu}[\p{L}\p{M}'’.-]{0,38}(?:(?:,? | \/ |\^)(?:(?:van|von|de|del|da|la) )?\p{Lu}[\p{L}\p{M}'’.-]{0,38}){0,5}(?![\p{L}\d_])/u;
const money =
  /^(?:(?:USD|CAD|GBP|EUR|CHF|AUD|US\$|CA\$|[$€£]) ?)?-?\d(?:[\d,.'\u00a0\u202f]| (?=\d{3}\b)){0,26}(?:[kKM]| ?(?:million|billion))?\b/;
const detail = /^(?:\[[^{}\r\n\]]{2,300}\]|[\p{L}\d[][^\n\r|;"\x60{}<>]{1,199})/u;
const isDetail = (value: string) =>
  !/^(?:null|undefined|unknown|string|text|false|true|none|NaN)\b|[=?_]|[a-z]\.[a-z]/i.test(
    value,
  ) && !/[a-z][A-Z]/.test(value);

export const rules: Record<BroadcastTypeId, Rule> = {
  email: {
    basic: { find: /[\w.+%-]{1,64}@[\w.-]+\.[a-z]{2,}/gi, starts: [{ special: "email" }] },
  },
  ip: {
    basic: {
      find: /\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[\da-f]{0,4}:){3,7}[\da-f]{0,4}|[\da-f]{0,4}::[\da-f]{1,4}\b/gi,
      starts: [
        {
          digits: [
            [1, 3],
            [1, 3],
            [1, 3],
            [1, 3],
          ],
          between: ".",
        },
        { special: "ipv6" },
      ],
    },
    patterns: [
      {
        find: /\b(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}\b/g,
        starts: [
          {
            digits: [
              [1, 3],
              [1, 3],
              [1, 3],
              [1, 3],
            ],
            between: ".",
            next: "/",
          },
        ],
      },
    ],
  },
  api_key: {
    basic: {
      find: /\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|npm_|hf_)[\w-]{8,}/gi,
      starts: [
        {
          words: [
            "sk-",
            "sk_",
            "ghp_",
            "gho_",
            "ghu_",
            "ghs_",
            "ghr_",
            "github_pat_",
            "glpat-",
            "xoxb-",
            "xoxa-",
            "xoxp-",
            "xoxr-",
            "xoxs-",
            "AIza",
            "AKIA",
            "npm_",
            "hf_",
          ],
        },
      ],
    },
    patterns: [
      {
        find: /\b(?:ASIA|ABIA|ACCA|AGPA|AIDA|AROA)[A-Z0-9]{16}\b|\b(?:AC|SK)[a-fA-F\d]{32}\b/g,
        starts: [
          { words: ["ASIA", "ABIA", "ACCA", "AGPA", "AIDA", "AROA"] },
          { words: ["AC", "SK"] },
        ],
      },
      {
        find: /\b(?:whsec_|(?:pk|rk)_(?:live|test)_|pypi-|gl(?:rt|ptt|ft|cbt|soat)-|xapp-|xox[ce]-|ya29\.|GOCSPX-|sbp_|dop_v1_|shp(?:at|ca|pa|ss)_|dapi|hvs\.|lin_api_)[\w-]{10,}/g,
        starts: [
          {
            words: [
              "whsec_",
              "pk_live_",
              "pk_test_",
              "rk_live_",
              "rk_test_",
              "pypi-",
              "glrt-",
              "glptt-",
              "glft-",
              "glcbt-",
              "glsoat-",
              "xapp-",
              "xoxc-",
              "xoxe-",
              "ya29.",
              "GOCSPX-",
              "sbp_",
              "dop_v1_",
              "shpat_",
              "shpca_",
              "shppa_",
              "shpss_",
              "dapi",
              "hvs.",
              "lin_api_",
            ],
          },
        ],
      },
      { find: /\bSG\.[\w-]{12,40}\.[\w-]{20,80}/g, starts: [{ words: ["SG."] }] },
      { find: /\b[A-Za-z\d]{75}AZDO[A-Za-z\d]{5}\b/g, starts: [{ special: "azure" }] },
      {
        find: /\bhttps:\/\/hooks\.slack\.com\/services\/[\w-]+\/[\w-]+\/[\w-]+/g,
        starts: [{ words: ["hooks.slack.com"], back: 8 }],
      },
    ],
    fields: [
      {
        label:
          /api key|access key(?: id)?|account key|subscription key|auth token|api token|client secret/,
        value: token,
        quoted: quotedToken,
        valid: literal,
      },
      { label: /api/, value: /^[a-f\d]{32}\b/i },
    ],
  },
  secret: {
    basic: {
      find: /\b(?:bearer\s+|[\w-]{0,64}(?:api[_-]?key|token|password|secret)\b["']?\s*[:=]\s*["']?)[\w.+/%=~-]{6,}/gi,
      starts: [{ words: ["bearer"] }, { special: "assignment" }],
    },
    fields: [
      {
        label:
          /password|passwd|passcode|pass|pwd|secret(?: key)?|token|api key|(?:access|encryption|signing|account|shared|webhook|private) key|signing salt|sid|authorization/,
        value: token,
        quoted: quotedToken,
        valid: literal,
      },
      { label: /bearer/, value: token, valid: (v, s) => s === "bare" && literal(v, s) },
      {
        label: /passphrase/,
        value: /^[^"\x60,;|\r\n]{5,128}/,
        valid: (v, s) => literal(v, s) || /^\p{L}+(?: \p{L}+){2,}$/u.test(v),
      },
    ],
  },
  private_key: {
    patterns: [
      {
        find: /-----BEGIN (?:[A-Z0-9-]{1,24} ){0,3}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9-]{1,24} ){0,3}PRIVATE KEY(?: BLOCK)?-----|$)/g,
        starts: [{ words: ["BEGIN "], back: 5 }],
      },
      { find: /\beyJ[\w-]{5,}\.eyJ[\w-]{5,}\.[\w-]{8,}/g, starts: [{ words: ["eyJ"] }] },
      // File views and diffs are read line by line, so a key's body arrives without its header.
      {
        find: /^[ \t]*(?=[^\r\n]{0,80}\d)(?=[^\r\n]{0,80}[a-z])(?=[^\r\n]{0,80}[A-Z])[A-Za-z\d+/]{60,76}={0,2}[ \t]*$/gm,
        starts: [{ special: "line" }],
      },
    ],
  },
  conn: {
    patterns: [
      {
        find: /\b[a-z][a-z\d+.-]{1,24}:\/\/[^\s:@/]{0,64}:[^\s@/]{1,128}@[^\s"'\x60<>]+/gi,
        starts: [{ special: "login" }],
      },
      {
        find: /\b(?:jdbc:|DefaultEndpointsProtocol=|Server=|Data Source=)[^\r\n"'\x60]{0,512}?(?:password|pwd|AccountKey)=[^\r\n"'\x60]+/gi,
        starts: [{ words: ["jdbc:", "DefaultEndpointsProtocol=", "Server=", "Data Source="] }],
      },
    ],
  },
  name: {
    patterns: [
      {
        find: /\b(?:Dr|Mr|Mrs|Ms|Prof)\. \p{Lu}[\p{L}'’-]{1,38}(?: \p{Lu}[\p{L}'’-]{1,38}){0,3}/gu,
        starts: [{ words: ["Dr. ", "Mr. ", "Mrs. ", "Ms. ", "Prof. "] }],
      },
    ],
    fields: [
      {
        repeats: true,
        label:
          /(?:first|last|given|family|full|sur|maiden|legal|middle|preferred) (?:names?|nm)|forenames?|surname|vorname|nachname|nom|prénom|patient|attending|driver|employee|contact|applicant|borrower|claimant|guardian|spouse|respondent|attn|attendees?|present|cardholder|holder/,
        value: person,
        valid: (v, source) =>
          v.length > 1 &&
          !/[a-z]\.[a-z]/.test(v) &&
          (v.includes(" ") || (source !== "bare" && !/[a-z][A-Z]/.test(v))),
      },
      {
        labelled: true,
        label: /name|from|to|cc|display|re/,
        value: person,
        valid: (v, source) => v.includes(" ") || (source === "column" && !/[a-z][A-Z]/.test(v)),
      },
    ],
  },
  phone: {
    patterns: [
      {
        find: /(?<![\w.+-])(?:\+?1[ .-]?)?(?:\([2-9]\d{2}\) ?|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}(?: ?(?:x|ext\.?) ?\d{1,6})?(?![\w-]|\.\d)/gi,
        starts: [
          { digits: [3, 3, 4], between: " .-" },
          { digits: [4, 3, 4], between: " .-" },
          { digits: [1, 3, 3, 4], between: " .-" },
          { digits: [1], next: " .-(" },
          { symbols: "+(" },
        ],
      },
      { find: /(?<![\w.])\+[1-9](?:[ ().-]?\d){7,14}(?![\w-]|\.\d)/g, starts: [{ symbols: "+" }] },
    ],
    fields: [
      {
        numbered: true,
        label: /phone|telephone|tel|tél|telefon|mobile|cell|fax|ph/,
        value: /^\+?[\d(][\d ().-]{6,22}\d(?: ?(?:x|ext\.?) ?\d{1,6})?(?!\w)/i,
      },
    ],
  },
  address: {
    patterns: [
      {
        find: /(?<![\w#])[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z] ?\d[ABCEGHJ-NPRSTV-Z]\d\b/gi,
        starts: [{ pair: "A9" }],
      },
      {
        find: /\b\d{1,6} (?:\p{Lu}[\p{L}\d'’.-]{0,30} ){1,5}(?:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Blvd|Boulevard|Lane|Ln|Way|Mews|Crescent|Cres|Court|Ct|Place|Pl|Terrace|Hwy|Parkway)\b\.?(?:,? (?:Suite|Unit|Apt)\.? [\w-]+)?/gu,
        starts: [{ digits: [[1, 6]], next: "A" }],
      },
      {
        find: /\b(?:P\.?O\.? Box|RR) \d{1,6}\b|\b[A-Z]{2} \d{5}(?:-\d{4})?\b/g,
        starts: [{ words: ["P.O", "PO"] }, { pair: "AA" }],
      },
    ],
    fields: [
      {
        labelled: true,
        label: /address|addr|street|line [12]|stra(?:ß|ss)e|adresse|property/,
        value: /^[\p{L}\d][\p{L}\d.,#'’() -]{2,119}/u,
        valid: (v) => /\d/.test(v) && /\p{L}/u.test(v) && v.includes(" ") && !/^0x/.test(v),
      },
      {
        label: /zip(?: code)?|postal(?: code| cd)?|postcode|plz/,
        value: /^[A-Z\d][A-Z\d -]{2,10}\b/i,
        valid: hasDigits,
      },
    ],
  },
  sin: {
    patterns: [
      {
        find: /(?<![\w.-])[1-79]\d{2}([ -])\d{3}\1\d{3}(?![\w-]|\.\d)/g,
        starts: [{ digits: [3, 3, 3], between: " -" }],
      },
    ],
    valid: luhn,
    fields: [
      {
        numbered: true,
        label: /s i n|nas|social insurance/,
        value: /^\(?\d{3}[ -]?\d{3}[ -]?\d{3}\b/,
      },
    ],
  },
  ssn: {
    patterns: [
      {
        find: /(?<![\w.-])(?!000|666|9)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\w-]|\.\d)/g,
        starts: [{ digits: [3, 2, 4], between: "-" }],
      },
    ],
    fields: [
      {
        numbered: true,
        label: /s s n|itin|social security|soc sec|tax id|tin/,
        value: /^(?!000|666)\d{3}[ -]?(?!00)\d{2}[ -]?(?!0000)\d{4}\b/,
      },
    ],
  },
  licence: {
    fields: [
      {
        numbered: true,
        label:
          /driver['’]?s? lic(?:en[cs]e)?|dl|führerschein|licen[cs]e|lic no|permis(?: de conduire)?/,
        value: id,
        valid: hasDigits,
      },
    ],
  },
  passport: {
    fields: [
      {
        numbered: true,
        label: /passport|passeport|reisepass|travel doc(?:ument)?/,
        value: id,
        valid: (v) => v.length >= 6 && hasDigits(v),
      },
    ],
  },
  other_id: {
    fields: [
      {
        numbered: true,
        label:
          /emp(?:loyee)?|staff|student|badge|matricule|pri|(?:government|gov|national) id|personnel|service no|worker|clearance file|code permanent|known travell?er/,
        value: id,
        valid: hasDigits,
      },
    ],
  },
  dob: {
    fields: [
      {
        label:
          /d o b|born|birth (?:dt|date|day)|date of birth|geburtsdatum|date de naissance|né(?:\(e\))? le|bday/,
        value:
          /^(?:(?:19|20)\d{6}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}[ -]?\p{L}{3,10}\.?[ -]?\d{2,4}|\p{L}{3,10}\.? \d{1,2},? \d{4})\b/u,
      },
    ],
  },
  traits: {
    fields: [
      {
        label:
          /religion|religious (?:preference|beliefs?|\/ cultural considerations)|race(?: eth)?|ethnicity|sexual orientation|political (?:affil(?:iation)?|beliefs?|views)|self id|party|faith/,
        labelled: true,
        value: detail,
        valid: isDetail,
      },
    ],
  },
  vehicle: {
    patterns: [{ find: /\b[A-HJ-NPR-Z\d]{13}\d{4}\b/g, starts: [{ special: "vehicle" }] }],
    valid: (v) => /[A-Z]/.test(v),
    fields: [
      {
        numbered: true,
        label: /vin|plate|tag|registration/,
        value: /^[A-Z\d][A-Z\d-]{1,16}(?: [A-Z\d]{1,5}){0,2}(?!\w)/,
        valid: (v) => v.length >= 4 && v.length <= 17 && /\d/.test(v),
      },
    ],
  },
  health_card: {
    fields: [
      {
        numbered: true,
        label:
          /health card|health (?:no|number)|ohip|ramq|phin?|phn|msp|hcn(?: on)?|hc no|assurance maladie/,
        value: id,
        valid: hasDigits,
      },
    ],
  },
  mrn: {
    fields: [
      {
        numbered: true,
        label:
          /mrn|mr|med(?:ical)? rec(?:ord)?|chart|dossier(?: médical)?|patient (?:id|no|number)/,
        value: id,
        valid: hasDigits,
      },
    ],
  },
  health_plan: {
    fields: [
      {
        numbered: true,
        label:
          /member|policy|subscriber|cert(?:ificate)?|plan|group|medicare|medicaid|beneficiary|pln/,
        value: id,
        valid: hasDigits,
      },
    ],
  },
  health_info: {
    fields: [
      {
        label:
          /diagnos(?:is|es|ed)|condition|problems|allerg(?:y|ies)|medications?|meds|drug|symptoms?|reason for visit|past history|dx|treatment|medical|disability/,
        labelled: true,
        value: detail,
        valid: isDetail,
      },
    ],
  },
  card: {
    patterns: [
      {
        find: /(?<![\w.+-])(?:(?:4\d|5[1-5]|2[2-7]|6[025]|35)(?:[ -]?\d){14}|3[47](?:[ -]?\d){13}|3(?:0[0-5]|[68]\d)(?:[ -]?\d){11}|4\d{12}|[46](?:[ -]?\d){18})(?![\w-]|\.\d)/g,
        starts: [{ longNumber: 13 }],
      },
    ],
    valid: luhn,
    fields: [
      {
        numbered: true,
        label: /card|pan|cc/,
        value: /^\d(?:[ -]?\d){12,18}(?![\w-])/,
        valid: luhn,
      },
    ],
  },
  card_sec: {
    fields: [
      {
        label: /cvv2?|cvc2?|cid|csc|security code|(?:code|(?:3 )?numbers) on the back/,
        value: /^\d{3,4}\b/,
      },
      {
        label: /exp(?:iry|ires|iration)?(?: date)?|good thru|valid thru/,
        value: /^(?:0[1-9]|1[0-2])(?: ?[/-] ?)?(?:20)?\d{2}\b/,
      },
      { label: /exp(?:iry|iration)? month/, value: /^(?:0?[1-9]|1[0-2])\b/ },
      { label: /exp(?:iry|iration)? year/, value: /^(?:20)?\d{2}\b/ },
      {
        repeats: true,
        label: /card holder(?: name)?|name on card|holder/,
        value:
          /^\p{L}[\p{L}\p{M}'’.-]{0,38}(?: \p{L}[\p{L}\p{M}'’.-]{0,38}){0,4}(?![\p{L}\p{M}\d_])/u,
        valid: (v, s) =>
          s === "bare"
            ? person.exec(v)?.[0].includes(" ") === true
            : v.includes(" ") || /^\p{Lu}\p{L}+$/u.test(v),
      },
    ],
  },
  bank: {
    patterns: [
      {
        find: /\b[A-Z]{2}\d{2}(?:[A-Z\d]{11,30}|(?: [A-Z\d]{4}){2,7}(?: [A-Z\d]{1,3})?)\b/g,
        starts: [{ pair: "AA" }],
      },
    ],
    valid: iban,
    fields: [
      {
        label:
          /(?:account|acct|a\/c|routing|aba|transit|institution|inst|branch|sort code|checking)(?: (?:no|num|number))?/,
        value: /^\d(?:[ -]?\d){2,24}\b/,
      },
      { numbered: true, label: /swift|bic/, value: /^[A-Z]{6}[A-Z\d]{2}(?:[A-Z\d]{3})?\b/ },
    ],
  },
  fin_detail: {
    fields: [
      {
        label:
          /salary|income|balance(?: due| cents)?|gross(?: pay| bi weekly)?|net(?: pay| worth)?|wages?|earnings|base pay|compensation|bonus|credit limit|bal|ytd|hourly|offer|ebitda|revenue|solde dû/,
        value: money,
        valid: (v, s) => /\d[.,]\d|[$€£]|\d[kM]/.test(v) || (s !== "bare" && /\d{5}/.test(v)),
      },
    ],
  },
  amounts: {
    basic: {
      find: /(?:US\$|[$€£])\s?\d[\d,.\u00a0\u202f]*|\b\d[\d,.\u00a0\u202f]{0,32}\s?(?:US\$|\$US\b|[$€£]|USD\b)/gi,
      starts: [{ special: "price" }, { unit: { words: ["USD"], symbols: true } }],
    },
    patterns: [
      {
        find: /(?:\b(?:CAD|USD|EUR|CHF|GBP|AUD) ?|(?:US|CA)?[$€£]\s?)\d[\d,.'\u00a0\u202f]*(?: ?[kKM]\b| (?:million|billion)\b|\/(?:day|week|month|hr)\b| \+ (?:HST|GST|VAT)\b)?/g,
        starts: [{ words: ["CAD", "USD", "EUR", "CHF", "GBP", "AUD"] }, { special: "price" }],
      },
      {
        find: /\b\d[\d,.]{0,25} ?(?:CAD|EUR|GBP|CHF|AUD)\b/g,
        starts: [{ unit: { words: ["CAD", "EUR", "GBP", "CHF", "AUD"] } }],
      },
    ],
    fields: [
      {
        label:
          /price|total|subtotal|cost|amount|rate|fee|umsatz|hst|gst|tax(?:es)?|due|paid|revenue|budget|amt/,
        value: money,
        valid: (v) => /^\d{1,12}(?:[.,]\d{3})*[.,]\d{2}$|[$€£]/.test(v),
      },
    ],
  },
  host: {
    patterns: [
      {
        find: /(?<![\w.-])(?:[a-z\d-]{1,63}\.){1,10}[a-z]{2,32}(?![\w(-]|\.[\w-])/gi,
        starts: [{ special: "domain" }],
      },
    ],
    valid: (v) => {
      if (v !== v.toLowerCase() && v !== v.toUpperCase()) return false;
      if (/\.(?:int|hq|corp|internal)\.[\w-]+\./i.test(v)) return true;
      if (!/\.(?:corp|lan|intranet|internal|local)$/i.test(v)) return false;
      return (
        /[\d-]|\.(?:corp|prod|stg|dev|cluster)\./i.test(v) ||
        /^[a-z]+\.(?:corp|lan|intranet|internal)$/i.test(v)
      );
    },
    fields: [
      {
        labelled: true,
        label: /host(?:name)?|fqdn|server|node/,
        value: /^[a-z][a-z\d-]{0,62}(?:\.[a-z\d-]{1,63}){0,8}(?![\w(<-]|\.\w|:(?!\d))/i,
        valid: (v) =>
          /[\d-]/.test(v) &&
          (v === v.toLowerCase() || v === v.toUpperCase()) &&
          !/\.(?:ts|tsx|js|json|py|md)$/i.test(v),
      },
    ],
  },
  cloud: {
    patterns: [
      {
        find: /\barn:aws[\w-]*:[\w-]*:[\w-]*:(?:\d{12})?:[^\s"'\x60,]+|\b(?:i|subnet|sg|vpc|ami|vol|rtb|eni|snap)-[0-9a-f]{8,17}\b/g,
        starts: [
          {
            words: [
              "arn:aws",
              "i-",
              "subnet-",
              "sg-",
              "vpc-",
              "ami-",
              "vol-",
              "rtb-",
              "eni-",
              "snap-",
            ],
          },
        ],
      },
      {
        find: /\/subscriptions\/[a-f\d-]{36}\/resourceGroups\/[^\s"'\x60]+/gi,
        starts: [{ words: ["subscriptions/"], back: 1 }],
      },
    ],
    fields: [
      { numbered: true, label: /account/, value: /^\d{12}\b/ },
      {
        numbered: true,
        label: /subscription|tenant|gcp project|project id|subnet id|vpc id|instance id/,
        value: /^[\w-]{8,64}\b/,
        valid: (v) => /\d/.test(v),
      },
    ],
  },
  device: {
    patterns: [
      {
        find: /\b(?:[\da-f]{2}[:-]){5}[\da-f]{2}\b|\b(?:[\da-f]{4}\.){2}[\da-f]{4}\b/gi,
        starts: [{ special: "hex" }],
      },
    ],
    fields: [
      {
        numbered: true,
        label: /serial|s\/n|mac|asset tag|imei|device id|service tag/,
        value: /^[\w.:-]{6,64}\b/,
        valid: (v) => /\d/.test(v),
      },
    ],
  },
  location: {
    patterns: [
      {
        find: /(?<![\w.])-?\d{1,2}\.\d{4,10}(?:° ?[NS])?, ?-?\d{1,3}\.\d{4,10}(?:° ?[EW])?(?!\w|\.\d)/g,
        starts: [
          { symbols: "-" },
          {
            digits: [
              [1, 2],
              [4, 10],
            ],
            between: ".",
          },
        ],
      },
    ],
    fields: [{ label: /lat(?:itude)?|lng|lon(?:g(?:itude)?)?/, value: /^-?\d{1,3}\.\d{2,10}\b/ }],
  },
  business: {
    patterns: [
      {
        find: /\b(?:Project|Operation) \p{Lu}[\p{L}-]{2,36}(?: \p{Lu}[\p{L}-]{2,36}){0,2}/gu,
        starts: [{ words: ["Project ", "Operation "] }],
      },
    ],
    fields: [
      {
        labelled: true,
        repeats: true,
        label: /client(?: name)?|customer|bill to|project|account name|codename|engagement|kunde/,
        value:
          /^\p{Lu}[\p{L}\d&'’.-]{1,35}(?: (?:&|\p{Lu}[\p{L}\d'’.-]{1,35})){0,6}(?![\p{L}\d_<(]|\.\p{L})/u,
        valid: (v, s) => v.includes(" ") || s === "column" || /^\p{Lu}\p{Ll}{2,}$/u.test(v),
      },
    ],
  },
  marking: {
    patterns: [
      {
        find: /\b(?:PROTECTED [ABC]|(?:TOP )?SECRET\/\/[A-Z, /-]{2,70}|TOP SECRET|CUI(?:\/\/[A-Z-]+)?|(?:STRICTLY |COMPANY |PROPRIETARY & )?CONFIDENTIAL|UNCLASSIFIED|Internal Use Only|ATTORNEY-CLIENT PRIVILEGED|CONFIDENTIEL|(?:STRENG )?VERTRAULICH|TLP:(?:RED|AMBER(?:\+STRICT)?|GREEN|WHITE|CLEAR))\b(?: [-–—] \p{Lu}{2,24}(?: \p{Lu}{2,24}){0,5}(?!\p{L}))?/gu,
        starts: [
          {
            words: [
              "PROTECTED ",
              "TOP SECRET",
              "SECRET//",
              "CUI",
              "STRICTLY ",
              "COMPANY ",
              "PROPRIETARY & ",
              "CONFIDENTIAL",
              "UNCLASSIFIED",
              "Internal Use Only",
              "ATTORNEY-CLIENT",
              "CONFIDENTIEL",
              "STRENG ",
              "VERTRAULICH",
              "TLP:",
            ],
          },
        ],
      },
    ],
    fields: [{ label: /classification|marking|sensitivity/, value: /^[A-Z][A-Z /-]{3,46}\b/ }],
  },
};
