import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";

/** WCAG 2.2 A and AA. axe tags each rule with the version that added it, so all five are needed. */
const WCAG_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** The open "New" menu, the element after its button. A screen behind it was audited on its own,
 * and the menu covers it: a button showing a sliver past the menu's edge reads as too small a
 * target, though a click there only closes the menu. */
export const OPEN_NEW_MENU = 'button[aria-expanded="true"] + div';

/** axe's WCAG A/AA violations on the page as it stands, one line per element, saying what and where;
 * only inside `within` when given. */
export async function axeViolations(page: Page, within?: string): Promise<string[]> {
	const axe = new AxeBuilder({ page }).withTags(WCAG_AA);
	const { violations } = await (within ? axe.include(within) : axe).analyze();
	return violations.flatMap((v) =>
		v.nodes.map((n) => `${v.id}: ${n.target.join(" ")}: ${n.failureSummary ?? v.help}`),
	);
}
