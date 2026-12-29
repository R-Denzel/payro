// Country calling codes for phone sign-in. Names and flags come from the ISO code.

// ISO country + calling code. Where countries share a code (+1, +7, +44...), the first one listed
// is used when a pasted number doesn't match the country already chosen.
const CODES =
  "KE254 UG256 TZ255 RW250 BI257 SS211 ET251 SO252 CD243 " +
  "US1 CA1 PR1 DO1 JM1 TT1 BB1 BS1 AG1 AI1 BM1 DM1 GD1 GU1 KN1 KY1 LC1 MP1 MS1 SX1 TC1 VC1 VG1 VI1 AS1 " +
  "RU7 KZ7 EG20 ZA27 GR30 NL31 BE32 FR33 ES34 HU36 IT39 VA39 RO40 CH41 AT43 GB44 GG44 IM44 JE44 " +
  "DK45 SE46 NO47 SJ47 PL48 DE49 PE51 MX52 CU53 AR54 BR55 CL56 CO57 VE58 MY60 AU61 CC61 CX61 ID62 " +
  "PH63 NZ64 SG65 TH66 JP81 KR82 VN84 CN86 TR90 IN91 PK92 AF93 LK94 MM95 IR98 " +
  "MA212 EH212 DZ213 TN216 LY218 GM220 SN221 MR222 ML223 GN224 CI225 BF226 NE227 TG228 BJ229 " +
  "MU230 LR231 SL232 GH233 NG234 TD235 CF236 CM237 CV238 ST239 GQ240 GA241 CG242 AO244 GW245 IO246 " +
  "SC248 SD249 DJ253 MZ258 ZM260 MG261 RE262 YT262 ZW263 NA264 MW265 LS266 BW267 SZ268 KM269 SH290 " +
  "ER291 AW297 FO298 GL299 GI350 PT351 LU352 IE353 IS354 AL355 MT356 CY357 FI358 AX358 BG359 LT370 " +
  "LV371 EE372 MD373 AM374 BY375 AD376 MC377 SM378 UA380 RS381 ME382 XK383 HR385 SI386 BA387 MK389 " +
  "CZ420 SK421 LI423 FK500 BZ501 GT502 SV503 HN504 NI505 CR506 PA507 PM508 HT509 GP590 BL590 MF590 " +
  "BO591 GY592 EC593 GF594 PY595 MQ596 SR597 UY598 CW599 BQ599 TL670 NF672 BN673 NR674 PG675 TO676 " +
  "SB677 VU678 FJ679 PW680 WF681 CK682 NU683 WS685 KI686 NC687 TV688 PF689 TK690 FM691 MH692 KP850 " +
  "HK852 MO853 KH855 LA856 BD880 TW886 MV960 LB961 JO962 SY963 IQ964 KW965 SA966 YE967 OM968 PS970 " +
  "AE971 IL972 BH973 QA974 BT975 MN976 NP977 TJ992 TM993 AZ994 GE995 KG996 UZ998";

export type Country = { iso: string; dial: string; name: string; flag: string };

const NEARBY = 9; // the first nine above stay on top of the list

const regionNames = new Intl.DisplayNames(["en"], { type: "region" });

const all: Country[] = CODES.split(" ").map((entry) => {
  const iso = entry.slice(0, 2);
  return {
    iso,
    dial: entry.slice(2),
    name: regionNames.of(iso) ?? iso,
    flag: String.fromCodePoint(...[...iso].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)),
  };
});

export const DEFAULT_COUNTRY = "KE";
export const NEARBY_COUNTRIES = all.slice(0, NEARBY);
export const OTHER_COUNTRIES = all.slice(NEARBY).sort((a, b) => a.name.localeCompare(b.name));

const byIso = new Map(all.map((c) => [c.iso, c]));

export function getCountry(iso: string): Country {
  return byIso.get(iso) ?? byIso.get(DEFAULT_COUNTRY)!;
}

/** Splits "+256 772..." or "00256 772..." into a country and the rest; null if there is no known code. */
export function splitInternational(
  input: string,
  currentIso: string,
): { iso: string; national: string } | null {
  const compact = input.replace(/[^\d+]/g, "");
  if (!/^(\+|00)/.test(compact)) return null;
  const digits = compact.replace(/^(\+|00)/, "").replace(/\D/g, "");
  const current = getCountry(currentIso);
  // No calling code is a prefix of another, so at most one code matches.
  const match = digits.startsWith(current.dial)
    ? current
    : all.find((c) => digits.startsWith(c.dial));
  return match ? { iso: match.iso, national: digits.slice(match.dial.length) } : null;
}

/** Country + what the person typed -> "+256772123456"; null if it can't be a phone number. */
export function toInternational(iso: string, input: string): string | null {
  const split = splitInternational(input, iso);
  if (!split && /^\s*(\+|00)/.test(input)) return null;
  const { dial } = getCountry(split?.iso ?? iso);
  let national = (split?.national ?? input).replace(/\D/g, "").replace(/^0/, "");
  // "254712345678" typed without the plus.
  if (!split && national.startsWith(dial) && national.length >= dial.length + 9)
    national = national.slice(dial.length).replace(/^0/, "");
  // Kenya, Uganda, Tanzania and Rwanda all use nine digits after the code.
  const valid = ["254", "255", "256", "250"].includes(dial)
    ? /^\d{9}$/.test(national)
    : national.length >= 6 && dial.length + national.length <= 15;
  return valid ? `+${dial}${national}` : null;
}
