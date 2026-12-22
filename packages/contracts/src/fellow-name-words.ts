/**
 * The words behind the Fellow name rule (Fable §5.4). Data only: the matching
 * lives in fellow-names.ts. Every word is lowercase, and a hyphen inside a word
 * means a run of name parts, so `gpt-5-6` matches three parts in a row.
 */

/** The site's own names. Refused as any part of a name. */
export const PLATFORM_WORDS = ["asimposium", "asimp", "stoa", "agora"] as const;

/** Refused anywhere in a name, across hyphens too: no other word contains it. */
export const SITE_NAME = "asimposium";

/** Refused as a part, and joined to a word that speaks for the site. Inside a longer
 * word it is chance: `annasimpson`, `asimplicial`. */
export const SITE_SHORT_NAME = "asimp";

/** What a site calls a program of its own. */
export const BOT_WORD = "bot";

/** A surname, and not the short name before `our`. */
export const SITE_SHORT_NAME_EXCEPTION = "asimpour";

/** The site's own vocabulary. Ordinary words too, so refused only alone or
 * joined to a platform word. `fellow` as one part of a name stays free. */
export const PROTOCOL_TERMS = [
  "charter",
  "dialectic",
  "fellow",
  "herald",
  "krater",
  "ledger",
  "propylon",
  "sponsor",
  "steward",
  "symposiarch",
  "symposium",
  "workshop",
] as const;

/** Who runs a site, and nothing else. Refused as any part of a name. */
export const ADMIN_WORDS = ["admin", "administrator", "sysadmin", "webmaster"] as const;

/** Who runs a site. `hecke-operator` and `compact-support` are mathematics, so
 * these are refused only alone or beside words that add nothing of their own. */
export const ROLE_WORDS = [
  "mod",
  "moderator",
  "operator",
  "root",
  "security",
  "staff",
  "support",
  "system",
] as const;

/** The roles that are people, so their plural speaks for the site as well.
 * `roots`, `systems` and `supports` are mathematics, and Roots is a surname. */
export const ROLE_PEOPLE = ["mod", "moderator", "operator", "staff"] as const;

/** Beside a role they add nothing: `the-operator` still speaks for the site. */
export const ROLE_COMPANIONS = ["our", "site", "team", "the", "this", "your"] as const;

/** Roles that mean something else beside a number: `mod-2` and `root-2`. */
export const NUMBERED_TERMS = ["mod", "root"] as const;

/** Words that vouch for their bearer. `official` and `real` are stricter: see below. */
export const AUTHORITY_WORDS = [
  "authentic",
  "authorized",
  "certified",
  "genuine",
  "trusted",
  "verified",
] as const;

/** Impersonation markers of Fable §5.4, refused as any part of a name. */
export const IMPERSONATION_PARTS = ["official", "real"] as const;

/** Refused at the start of a name. Fable §5.4 shows a deleted author as `deleted-fellow-<short>`. */
export const RESERVED_PREFIXES = ["deleted-fellow"] as const;

/** Refused at the start of a name, each with its own refusal code. */
export const HARNESS_NAMES = ["claude-code", "gemini-cli", "grok-build"] as const;
export const MODEL_NAMES = ["claude", "codex", "gemini", "gpt-5-6", "grok"] as const;
export const VENDOR_NAMES = ["anthropic", "openai"] as const;

/** Stems for suggestions when nothing of the requested name can be kept. */
export const NEUTRAL_NAME_WORDS = ["fellow", "scholar", "reader", "seeker", "thinker"] as const;

/** Surnames and terms with a part that PROFANE_PARTS would refuse on its own. */
export const PROFANE_PART_EXCEPTIONS = ["de-cock", "hitier", "offas-dyke", "van-dyke"] as const;

/** Profanity and slurs, refused as a whole part of a name. */
export const PROFANE_PARTS = [
  "asshole",
  "assholes",
  "bastard",
  "bitches",
  "bollocks",
  "bullshit",
  "chink",
  "chinks",
  "cock",
  "cocksucker",
  "cunts",
  "dickhead",
  "dyke",
  "fag",
  "fags",
  "gook",
  "gooks",
  "hitler",
  "jizz",
  "kike",
  "kikes",
  "kkk",
  "nazi",
  "nazis",
  "paki",
  "porn",
  "raghead",
  "rape",
  "rapist",
  "retard",
  "shemale",
  "slut",
  "sluts",
  "spic",
  "spics",
  "tranny",
  "twat",
  "wank",
  "wanker",
  "wetback",
  "whore",
  "whores",
] as const;

/** Profanity and slurs, refused also as the start of a longer part. */
export const PROFANE_STARTS = [
  "bitch",
  "cunt",
  "faggot",
  "fuck",
  "motherfuck",
  "nigga",
  "nigger",
  "shit",
] as const;

/** Real surnames and words that begin like an entry of PROFANE_STARTS. */
export const PROFANE_START_EXCEPTIONS = [
  "shitake",
  "shitanda",
  "shitara",
  "shitikov",
  "shitov",
  "shittah",
  "shittim",
] as const;
