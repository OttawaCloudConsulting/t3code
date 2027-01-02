import { msg } from "gt-i18n";

/** Kinds of text Broadcast mode can hide. The ids are saved in client settings, so never rename one. */
export const BROADCAST_GROUPS = [
  {
    id: "credentials",
    label: msg("Credentials"),
    types: [
      { id: "api_key", label: msg("API keys") },
      { id: "secret", label: msg("Passwords, tokens and labeled secrets") },
      { id: "private_key", label: msg("Private keys and JWTs") },
      { id: "conn", label: msg("Connection strings") },
    ],
  },
  {
    id: "contact",
    label: msg("Contact details"),
    types: [
      { id: "name", label: msg("People's names") },
      { id: "email", label: msg("Email addresses") },
      { id: "phone", label: msg("Phone numbers") },
      { id: "address", label: msg("Street addresses and postal codes") },
    ],
  },
  {
    id: "identity",
    label: msg("Identity"),
    types: [
      { id: "sin", label: msg("Social insurance numbers (Canada)") },
      { id: "ssn", label: msg("Social Security numbers (US)") },
      { id: "licence", label: msg("Driver's licenses") },
      { id: "passport", label: msg("Passport numbers") },
      { id: "other_id", label: msg("Employee, student and government IDs") },
      { id: "dob", label: msg("Dates of birth") },
      { id: "traits", label: msg("Race, beliefs and similar traits") },
      { id: "vehicle", label: msg("Vehicle IDs and license plates") },
    ],
  },
  {
    id: "health",
    label: msg("Health"),
    types: [
      { id: "health_card", label: msg("Health card numbers") },
      { id: "mrn", label: msg("Medical record numbers") },
      { id: "health_plan", label: msg("Health plan and insurance numbers") },
      { id: "health_info", label: msg("Health details") },
    ],
  },
  {
    id: "payment",
    label: msg("Payment and banking"),
    types: [
      { id: "card", label: msg("Card numbers") },
      { id: "card_sec", label: msg("Cardholder names, expiry dates and security codes") },
      { id: "bank", label: msg("Bank account numbers") },
      { id: "fin_detail", label: msg("Balances and income") },
      { id: "amounts", label: msg("Prices and totals") },
    ],
  },
  {
    id: "infrastructure",
    label: msg("Infrastructure"),
    types: [
      { id: "ip", label: msg("IP addresses") },
      { id: "host", label: msg("Internal hostnames") },
      { id: "cloud", label: msg("Cloud account and resource IDs") },
      { id: "device", label: msg("Device IDs") },
      { id: "location", label: msg("Precise locations") },
    ],
  },
  {
    id: "business",
    label: msg("Confidential business"),
    types: [
      { id: "business", label: msg("Business details") },
      { id: "marking", label: msg("Classification markings") },
    ],
  },
] as const;

export type BroadcastTypeId = (typeof BROADCAST_GROUPS)[number]["types"][number]["id"];

/**
 * Each pack holds the types its source names. Biometrics are left out because text patterns cannot
 * find them. PCI DSS covers a name only as part of a card, so `card_sec` holds cardholder names.
 */
export const BROADCAST_PACKS = [
  { id: "basic", label: msg("Basic"), types: ["api_key", "secret", "email", "ip", "amounts"] },
  {
    id: "developer",
    label: msg("Developer secrets"),
    types: ["api_key", "secret", "private_key", "conn", "host", "ip"],
  },
  { id: "pci", label: msg("PCI DSS"), types: ["card", "card_sec"] },
  {
    id: "pipeda",
    label: msg("PIPEDA"),
    types: [
      "name",
      "email",
      "address",
      "sin",
      "other_id",
      "dob",
      "traits",
      "health_card",
      "health_info",
      "bank",
      "fin_detail",
      "ip",
      "location",
    ],
  },
  {
    id: "hipaa",
    label: msg("HIPAA"),
    types: [
      "name",
      "email",
      "phone",
      "address",
      "ssn",
      "licence",
      "other_id",
      "dob",
      "vehicle",
      "mrn",
      "health_plan",
      "bank",
      "ip",
      "device",
    ],
  },
  {
    id: "ny_shield",
    label: msg("NY SHIELD"),
    types: [
      "secret",
      "email",
      "ssn",
      "licence",
      "health_plan",
      "health_info",
      "card",
      "card_sec",
      "bank",
    ],
  },
  {
    id: "ccpa",
    label: msg("CCPA"),
    types: [
      "secret",
      "name",
      "email",
      "phone",
      "address",
      "ssn",
      "licence",
      "passport",
      "traits",
      "health_info",
      "card",
      "card_sec",
      "bank",
      "fin_detail",
      "ip",
      "device",
      "location",
    ],
  },
  {
    id: "gdpr",
    label: msg("GDPR"),
    types: ["name", "other_id", "traits", "health_info", "ip", "device", "location"],
  },
  {
    id: "cui",
    label: msg("CUI / NIST 800-171"),
    types: [
      "secret",
      "name",
      "phone",
      "address",
      "ssn",
      "licence",
      "other_id",
      "dob",
      "traits",
      "health_info",
      "bank",
      "business",
    ],
  },
] as const satisfies ReadonlyArray<{
  id: string;
  label: string;
  types: ReadonlyArray<BroadcastTypeId>;
}>;

/** Types locked on by the selected packs. Ids this version does not know are ignored. */
export function broadcastPackTypes(packIds: ReadonlyArray<string>): Set<BroadcastTypeId> {
  return new Set(
    BROADCAST_PACKS.filter((pack) => packIds.includes(pack.id)).flatMap((pack) => pack.types),
  );
}
