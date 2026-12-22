// Where a Monero buyer says they live, for the tax in the price: the account page asks, and guesses
// nothing from the connection. Billing hands the country, and a province in Canada, to Stripe Tax.

/** ISO 3166-1 alpha-2 codes, and Kosovo's XK, where people live (no Antarctica or uninhabited
 * islands, which Stripe Tax can't place); the browser names them. */
const COUNTRY_CODES = (
	"AD AE AF AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS " +
	"BT BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE " +
	"EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK " +
	"HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC " +
	"LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA " +
	"NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
	"SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO " +
	"TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW"
).split(" ");

/** Every country, by name. */
export function countries(): { code: string; name: string }[] {
	const names = new Intl.DisplayNames(["en"], { type: "region" });
	return COUNTRY_CODES.map((code) => ({ code, name: names.of(code) ?? code })).sort((a, b) =>
		a.name.localeCompare(b.name, "en"),
	);
}

/** The countries that also need a province: Stripe Tax can't place a Canadian sale without one. */
export const PROVINCES: Record<string, { code: string; name: string }[]> = {
	CA: [
		{ code: "AB", name: "Alberta" },
		{ code: "BC", name: "British Columbia" },
		{ code: "MB", name: "Manitoba" },
		{ code: "NB", name: "New Brunswick" },
		{ code: "NL", name: "Newfoundland and Labrador" },
		{ code: "NT", name: "Northwest Territories" },
		{ code: "NS", name: "Nova Scotia" },
		{ code: "NU", name: "Nunavut" },
		{ code: "ON", name: "Ontario" },
		{ code: "PE", name: "Prince Edward Island" },
		{ code: "QC", name: "Quebec" },
		{ code: "SK", name: "Saskatchewan" },
		{ code: "YT", name: "Yukon" },
	],
};
