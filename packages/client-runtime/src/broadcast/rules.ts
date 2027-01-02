import type { BroadcastTypeId } from "./catalog.ts";

type ValueSource = "bare" | "assignment" | "quoted" | "column";

export interface Field {
  readonly label: RegExp;
  readonly numbered?: boolean;
  /** A full name found by this label is hidden wherever else it appears. */
  readonly repeats?: boolean;
  readonly value: RegExp;
  readonly quoted?: RegExp;
  readonly valid?: (value: string, source: ValueSource) => boolean;
}

interface Rule {
  readonly basic?: RegExp;
  readonly patterns?: readonly RegExp[];
  readonly valid?: (value: string) => boolean;
  readonly fields?: readonly Field[];
}

function luhn(value: string) {
  const digits = value.replace(/\D/g, "");
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const n = Number(digits[i]) * ((digits.length - i) % 2 === 0 ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return sum % 10 === 0;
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
function literal(value: string, source: ValueSource) {
  if (
    /^(?:true|false|null|undefined|string|number|unknown|required|none|redacted|password|secret|token|bearer|basic)$/i.test(
      value,
    )
  )
    return false;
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
const isDetail = (value: string, source: ValueSource) =>
  source !== "bare" &&
  !/^(?:null|undefined|unknown|string|text|false|true|none|NaN)\b|[=?_]|[a-z]\.[a-z]/i.test(
    value,
  ) &&
  !/[a-z][A-Z]/.test(value);

export const rules: Record<BroadcastTypeId, Rule> = {
  email: { basic: /[\w.+%-]{1,64}@[\w.-]+\.[a-z]{2,}/gi },
  ip: {
    basic:
      /\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[\da-f]{0,4}:){3,7}[\da-f]{0,4}|[\da-f]{0,4}::[\da-f]{1,4}\b/gi,
    patterns: [/\b(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}\b/g],
  },
  api_key: {
    basic: /\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|npm_|hf_)[\w-]{8,}/gi,
    patterns: [
      /\b(?:ASIA|ABIA|ACCA|AGPA|AIDA|AROA)[A-Z0-9]{16}\b|\b(?:AC|SK)[a-fA-F\d]{32}\b/g,
      /\b(?:whsec_|(?:pk|rk)_(?:live|test)_|pypi-|gl(?:rt|ptt|ft|cbt|soat)-|xapp-|xox[ce]-|ya29\.|GOCSPX-|sbp_|dop_v1_|shp(?:at|ca|pa|ss)_|dapi|hvs\.|lin_api_)[\w-]{10,}/g,
      /\bSG\.[\w-]{12,40}\.[\w-]{20,80}|\b[A-Za-z\d]{75}AZDO[A-Za-z\d]{5}\b/g,
      /\bhttps:\/\/hooks\.slack\.com\/services\/[\w-]+\/[\w-]+\/[\w-]+/g,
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
    basic:
      /\b(?:bearer\s+|[\w-]{0,64}(?:api[_-]?key|token|password|secret)\b["']?\s*[:=]\s*["']?)[\w.+/%=~-]{6,}/gi,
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
      /-----BEGIN (?:[A-Z0-9-]{1,24} ){0,3}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9-]{1,24} ){0,3}PRIVATE KEY(?: BLOCK)?-----|$)/g,
      /\beyJ[\w-]{5,}\.eyJ[\w-]{5,}\.[\w-]{8,}/g,
      // File views and diffs are read line by line, so a key's body arrives without its header.
      /^[ \t]*(?=[^\r\n]{0,80}\d)(?=[^\r\n]{0,80}[a-z])(?=[^\r\n]{0,80}[A-Z])[A-Za-z\d+/]{60,76}={0,2}[ \t]*$/gm,
    ],
  },
  conn: {
    patterns: [
      /\b[a-z][a-z\d+.-]{1,24}:\/\/[^\s:@/]{0,64}:[^\s@/]{1,128}@[^\s"'\x60<>]+/gi,
      /\b(?:jdbc:|DefaultEndpointsProtocol=|Server=|Data Source=)[^\r\n"'\x60]{0,512}?(?:password|pwd|AccountKey)=[^\r\n"'\x60]+/gi,
    ],
  },
  name: {
    patterns: [
      /\b(?:Dr|Mr|Mrs|Ms|Prof)\. \p{Lu}[\p{L}'’-]{1,38}(?: \p{Lu}[\p{L}'’-]{1,38}){0,3}/gu,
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
        label: /name|from|to|cc|display|re/,
        value: person,
        valid: (v, source) =>
          source !== "bare" && (v.includes(" ") || (source === "column" && !/[a-z][A-Z]/.test(v))),
      },
    ],
  },
  phone: {
    patterns: [
      /(?<![\w.+-])(?:\+?1[ .-]?)?(?:\([2-9]\d{2}\) ?|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}(?: ?(?:x|ext\.?) ?\d{1,6})?(?![\w-]|\.\d)/gi,
      /(?<![\w.])\+[1-9](?:[ ().-]?\d){7,14}(?![\w-]|\.\d)/g,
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
      /(?<![\w#])[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z] ?\d[ABCEGHJ-NPRSTV-Z]\d\b/gi,
      /\b\d{1,6} (?:\p{Lu}[\p{L}\d'’.-]{0,30} ){1,5}(?:St|Street|Ave|Avenue|Rd|Road|Dr|Drive|Blvd|Boulevard|Lane|Ln|Way|Mews|Crescent|Cres|Court|Ct|Place|Pl|Terrace|Hwy|Parkway)\b\.?(?:,? (?:Suite|Unit|Apt)\.? [\w-]+)?/gu,
      /\b(?:P\.?O\.? Box|RR) \d{1,6}\b|\b[A-Z]{2} \d{5}(?:-\d{4})?\b/g,
    ],
    fields: [
      {
        label: /address|addr|street|line [12]|stra(?:ß|ss)e|adresse|property/,
        value: /^[\p{L}\d][\p{L}\d.,#'’() -]{2,119}/u,
        valid: (v, s) =>
          s !== "bare" && /\d/.test(v) && /\p{L}/u.test(v) && v.includes(" ") && !/^0x/.test(v),
      },
      {
        label: /zip(?: code)?|postal(?: code| cd)?|postcode|plz/,
        value: /^[A-Z\d][A-Z\d -]{2,10}\b/i,
        valid: hasDigits,
      },
    ],
  },
  sin: {
    patterns: [/(?<![\w.-])[1-79]\d{2}([ -])\d{3}\1\d{3}(?![\w-]|\.\d)/g],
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
    patterns: [/(?<![\w.-])(?!000|666|9)\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![\w-]|\.\d)/g],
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
        value: detail,
        valid: isDetail,
      },
    ],
  },
  vehicle: {
    patterns: [/\b[A-HJ-NPR-Z\d]{13}\d{4}\b/g],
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
        value: detail,
        valid: isDetail,
      },
    ],
  },
  card: {
    patterns: [
      /(?<![\w.+-])(?:(?:4\d|5[1-5]|2[2-7]|6[025]|35)(?:[ -]?\d){14}|3[47](?:[ -]?\d){13}|3(?:0[0-5]|[68]\d)(?:[ -]?\d){11}|4\d{12}|[46](?:[ -]?\d){18})(?![\w-]|\.\d)/g,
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
    patterns: [/\b[A-Z]{2}\d{2}(?:[A-Z\d]{11,30}|(?: [A-Z\d]{4}){2,7}(?: [A-Z\d]{1,3})?)\b/g],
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
    basic:
      /(?:US\$|[$€£])\s?\d[\d,.\u00a0\u202f]*|\b\d[\d,.\u00a0\u202f]{0,32}\s?(?:US\$|\$US\b|[$€£]|USD\b)/gi,
    patterns: [
      /(?:\b(?:CAD|USD|EUR|CHF|GBP|AUD) ?|(?:US|CA)?[$€£]\s?)\d[\d,.'\u00a0\u202f]*(?: ?[kKM]\b| (?:million|billion)\b|\/(?:day|week|month|hr)\b| \+ (?:HST|GST|VAT)\b)?/g,
      /\b\d[\d,.]{0,25} ?(?:CAD|EUR|GBP|CHF|AUD)\b/g,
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
    patterns: [/(?<![\w.-])(?:[a-z\d-]{1,63}\.){1,10}[a-z]{2,32}(?![\w(-]|\.[\w-])/gi],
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
        label: /host(?:name)?|fqdn|server|node/,
        value: /^[a-z][a-z\d-]{0,62}(?:\.[a-z\d-]{1,63}){0,8}(?![\w(<-]|\.\w|:(?!\d))/i,
        valid: (v, s) =>
          s !== "bare" &&
          /[\d-]/.test(v) &&
          (v === v.toLowerCase() || v === v.toUpperCase()) &&
          !/\.(?:ts|tsx|js|json|py|md)$/i.test(v),
      },
    ],
  },
  cloud: {
    patterns: [
      /\barn:aws[\w-]*:[\w-]*:[\w-]*:(?:\d{12})?:[^\s"'\x60,]+|\b(?:i|subnet|sg|vpc|ami|vol|rtb|eni|snap)-[0-9a-f]{8,17}\b/g,
      /\/subscriptions\/[a-f\d-]{36}\/resourceGroups\/[^\s"'\x60]+/gi,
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
    patterns: [/\b(?:[\da-f]{2}[:-]){5}[\da-f]{2}\b|\b(?:[\da-f]{4}\.){2}[\da-f]{4}\b/gi],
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
      /(?<![\w.])-?\d{1,2}\.\d{4,10}(?:° ?[NS])?, ?-?\d{1,3}\.\d{4,10}(?:° ?[EW])?(?!\w|\.\d)/g,
    ],
    fields: [{ label: /lat(?:itude)?|lng|lon(?:g(?:itude)?)?/, value: /^-?\d{1,3}\.\d{2,10}\b/ }],
  },
  business: {
    patterns: [/\b(?:Project|Operation) \p{Lu}[\p{L}-]{2,36}(?: \p{Lu}[\p{L}-]{2,36}){0,2}/gu],
    fields: [
      {
        repeats: true,
        label: /client(?: name)?|customer|bill to|project|account name|codename|engagement|kunde/,
        value:
          /^\p{Lu}[\p{L}\d&'’.-]{1,35}(?: (?:&|\p{Lu}[\p{L}\d'’.-]{1,35})){0,6}(?![\p{L}\d_<(]|\.\p{L})/u,
        valid: (v, s) =>
          s !== "bare" && (v.includes(" ") || s === "column" || /^\p{Lu}\p{Ll}{2,}$/u.test(v)),
      },
    ],
  },
  marking: {
    patterns: [
      /\b(?:PROTECTED [ABC]|(?:TOP )?SECRET\/\/[A-Z, /-]{2,70}|TOP SECRET|CUI(?:\/\/[A-Z-]+)?|(?:STRICTLY |COMPANY |PROPRIETARY & )?CONFIDENTIAL|UNCLASSIFIED|Internal Use Only|ATTORNEY-CLIENT PRIVILEGED|CONFIDENTIEL|(?:STRENG )?VERTRAULICH|TLP:(?:RED|AMBER(?:\+STRICT)?|GREEN|WHITE|CLEAR))\b(?: [-–—] \p{Lu}{2,24}(?: \p{Lu}{2,24}){0,5}(?!\p{L}))?/gu,
    ],
    fields: [{ label: /classification|marking|sensitivity/, value: /^[A-Z][A-Z /-]{3,46}\b/ }],
  },
};
