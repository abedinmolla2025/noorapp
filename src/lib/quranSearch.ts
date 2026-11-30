// Bengali surah names + tolerant matching for the Quran list search.
//
// The surah data (AlQuran Cloud API + the bundled fallback
// src/data/quran_surahs.json) carries only the Arabic name, the English
// transliterated name (e.g. "Al-Baqara") and the English translation
// ("The Cow") — there is no Bengali name anywhere in the data. So a
// Bengali query ("বাকারা") could never match, and a Latin query with a
// common transliteration variant ("Baqarah" vs the API's "Baqara") could
// not match either. This module supplies the missing Bengali names
// (standard Bangladeshi spellings, as used in the Muhiuddin Khan Bengali
// translation the app itself uses as its Bengali edition) and a matcher
// that tolerates the usual transliteration variation.

export const BENGALI_SURAH_NAMES: Record<number, string> = {
  1: "আল-ফাতিহা",
  2: "আল-বাকারা",
  3: "আলে-ইমরান",
  4: "আন-নিসা",
  5: "আল-মায়েদা",
  6: "আল-আনআম",
  7: "আল-আরাফ",
  8: "আল-আনফাল",
  9: "আত-তাওবা",
  10: "ইউনুস",
  11: "হুদ",
  12: "ইউসুফ",
  13: "আর-রাদ",
  14: "ইবরাহীম",
  15: "আল-হিজর",
  16: "আন-নাহল",
  17: "বনী-ইসরাঈল",
  18: "আল-কাহফ",
  19: "মারইয়াম",
  20: "ত্বা-হা",
  21: "আল-আম্বিয়া",
  22: "আল-হজ্জ",
  23: "আল-মু'মিনূন",
  24: "আন-নূর",
  25: "আল-ফুরকান",
  26: "আশ-শু'আরা",
  27: "আন-নামল",
  28: "আল-কাসাস",
  29: "আল-আনকাবূত",
  30: "আর-রূম",
  31: "লুকমান",
  32: "আস-সাজদা",
  33: "আল-আহযাব",
  34: "সাবা",
  35: "ফাতির",
  36: "ইয়া-সীন",
  37: "আস-সাফফাত",
  38: "সোয়াদ",
  39: "আয-যুমার",
  40: "আল-মু'মিন",
  41: "হা-মীম আস-সাজদা",
  42: "আশ-শূরা",
  43: "আয-যুখরুফ",
  44: "আদ-দুখান",
  45: "আল-জাসিয়া",
  46: "আল-আহকাফ",
  47: "মুহাম্মদ",
  48: "আল-ফাতহ",
  49: "আল-হুজুরাত",
  50: "কাফ",
  51: "আয-যারিয়াত",
  52: "আত-তূর",
  53: "আন-নাজম",
  54: "আল-কামার",
  55: "আর-রাহমান",
  56: "আল-ওয়াকিয়া",
  57: "আল-হাদীদ",
  58: "আল-মুজাদিলা",
  59: "আল-হাশর",
  60: "আল-মুমতাহিনা",
  61: "আস-সাফ",
  62: "আল-জুমু'আ",
  63: "আল-মুনাফিকূন",
  64: "আত-তাগাবুন",
  65: "আত-তালাক",
  66: "আত-তাহরীম",
  67: "আল-মুলক",
  68: "আল-কলম",
  69: "আল-হাক্কাহ",
  70: "আল-মা'আরিজ",
  71: "নূহ",
  72: "আল-জ্বিন",
  73: "আল-মুযযাম্মিল",
  74: "আল-মুদ্দাসসির",
  75: "আল-কিয়ামাহ",
  76: "আদ-দাহর",
  77: "আল-মুরসালাত",
  78: "আন-নাবা",
  79: "আন-নাযি'আত",
  80: "আবাসা",
  81: "আত-তাকভীর",
  82: "আল-ইনফিতার",
  83: "আল-মুতাফফিফীন",
  84: "আল-ইনশিকাক",
  85: "আল-বুরূজ",
  86: "আত-তারিক",
  87: "আল-আ'লা",
  88: "আল-গাশিয়া",
  89: "আল-ফাজর",
  90: "আল-বালাদ",
  91: "আশ-শামস",
  92: "আল-লাইল",
  93: "আদ-দুহা",
  94: "আশ-শারহ",
  95: "আত-তীন",
  96: "আল-আলাক",
  97: "আল-কদর",
  98: "আল-বাইয়্যিনাহ",
  99: "আয-যিলযাল",
  100: "আল-আদিয়াত",
  101: "আল-কারি'আহ",
  102: "আত-তাকাসুর",
  103: "আল-আসর",
  104: "আল-হুমাযা",
  105: "আল-ফীল",
  106: "কুরাইশ",
  107: "আল-মা'ঊন",
  108: "আল-কাউসার",
  109: "আল-কাফিরূন",
  110: "আন-নাসর",
  111: "আল-মাসাদ",
  112: "আল-ইখলাস",
  113: "আল-ফালাক",
  114: "আন-নাস",
};

// Well-known alternate Bengali titles for surahs that carry two common
// names. Kept deliberately short: only titles a reader would plausibly
// type instead of the primary name above.
export const BENGALI_SURAH_ALIASES: Record<number, string[]> = {
  40: ["গাফির"],
  41: ["ফুসসিলাত"],
  76: ["আল-ইনসান"],
  94: ["আলাম নাশরাহ"],
  111: ["আল-লাহাব"],
};

// Latin transliteration is inconsistent across sources ("Baqara" vs
// "Baqarah", "Faatiha" vs "Fatiha", "Yaseen" vs "Yasin"), so compare a
// normalised form: lowercase, punctuation stripped, leading "Al-"
// dropped, long vowels collapsed ("ee" -> "i", "oo" -> "u", doubled
// letters collapsed). Verified against all 114 API names — e.g.
// "Baqarah"/"Al-Baqarah" -> surah 2 only, "Nooh"/"Nuh" -> surah 71 only.
const normalizeLatin = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/^al/, "")
    .replace(/ee/g, "i")
    .replace(/oo/g, "u")
    .replace(/(.)\1+/g, "$1");

const matchesLatin = (candidate: string, rawQuery: string): boolean => {
  const q = normalizeLatin(rawQuery);
  if (!q) return false; // query has no Latin letters; nothing Latin to match
  const c = normalizeLatin(candidate);
  if (c.includes(q)) return true;
  // Trailing-"h" variants: "Baqarah" for the API's "Baqara". Only tried
  // for queries longer than 3 chars — shorter ones (e.g. "Nooh" -> "no")
  // would match spuriously.
  if (q.length > 3 && q.endsWith("h")) return c.includes(q.slice(0, -1));
  return false;
};

// Bengali transliteration also varies in vowel length ("ইয়াসীন" vs
// "ইয়াসিন", "মূলক" vs "মুলক", "রাহমান" vs the common "রহমান"), so
// collapse long vowels and drop the "া" vowel sign on both sides before
// comparing. The word "সূরা" is dropped from the query, and matching is
// a substring match, so "বাকারা" finds "আল-বাকারা" without any prefix
// table.
const normalizeBengali = (s: string): string =>
  s
    .replace(/সূরা/g, "")
    .replace(/ী/g, "ি")
    .replace(/ূ/g, "ু")
    .replace(/া/g, "")
    .replace(/[^\u0980-\u09FE]/g, "");

const matchesBengali = (candidate: string, rawQuery: string): boolean => {
  const q = normalizeBengali(rawQuery);
  if (!q) return false; // query has no Bengali letters; nothing Bengali to match
  return normalizeBengali(candidate).includes(q);
};

export interface SearchableSurah {
  number: number;
  name: string;
  englishName: string;
  englishNameTranslation: string;
}

export const surahMatchesQuery = (surah: SearchableSurah, rawQuery: string): boolean => {
  const query = rawQuery.trim();
  if (!query) return true;
  if (surah.number.toString().includes(query)) return true;
  if (surah.name.includes(query)) return true; // Arabic-script query
  if (matchesLatin(surah.englishName, query)) return true;
  if (matchesLatin(surah.englishNameTranslation, query)) return true;
  const bnName = BENGALI_SURAH_NAMES[surah.number];
  if (bnName && matchesBengali(bnName, query)) return true;
  const aliases = BENGALI_SURAH_ALIASES[surah.number] ?? [];
  return aliases.some((a) => matchesBengali(a, query));
};
