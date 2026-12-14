import { useLingui } from "@lingui/react/macro";
import { ALargeSmall, Contrast, Languages, Palette, Rows3 } from "lucide-react";
import { useEffect, useState } from "react";
import { useCan, usePlatform } from "../../../../context/PlatformContext";
import { isAutofillDensity, usePrefs } from "../../../../hooks/usePrefs";
import {
	activateLocale,
	chosenLanguage,
	type Locale,
	locales,
	resolveLocale,
	setChosenLanguage,
	systemLocaleTag,
} from "../../../../i18n";
import { SelectField } from "../../../components/ui/select-field";
import { TEXT_SIZE_STEPS } from "../../../display";
import { useDisplay } from "../../../hooks/useDisplay";
import { type ThemeMode, useTheme } from "../../../hooks/useTheme";
import { useSetVaultPalette, useVaultPalette } from "../../../hooks/useVaultName";
import { PALETTES, type PaletteId, paletteGroups } from "../../../palettes";
import { Row, Section } from "./primitives";

/** Appearance (theme, text size, contrast, language, and the in-page menu's row density). Shown
 *  under the General tab. */
export function AppearanceSection() {
	const { themeMode, setThemeMode } = useTheme();
	const palette = useVaultPalette();
	const setPalette = useSetVaultPalette();
	const { prefs, update } = usePrefs();
	const { shell } = usePlatform();
	const hasAutofillToggle = useCan("autofillToggle");
	const { textSize, setTextSize, systemScale, contrast, setContrast, systemContrast } =
		useDisplay();
	const { t, i18n } = useLingui();
	const percent = (scale: number) =>
		new Intl.NumberFormat(i18n.locale, { style: "percent" }).format(scale);
	const systemPercent = percent(systemScale);
	const [language, setLanguage] = useState<Locale | "system">(() => chosenLanguage() ?? "system");
	const [titleBar, setTitleBar] = useState<boolean | null>(() =>
		shell.windowTitleBar ? shell.windowTitleBar.active : null,
	);

	useEffect(() => {
		const control = shell.windowTitleBar;
		if (!control) return;
		let alive = true;
		void control
			.get()
			.then((custom) => {
				if (alive) setTitleBar(custom);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [shell]);

	// Applied at once: the catalog swaps and every rendered string follows (#163).
	const chooseLanguage = (value: Locale | "system") => {
		setLanguage(value);
		setChosenLanguage(value === "system" ? null : value);
		void activateLocale(value === "system" ? resolveLocale(systemLocaleTag()) : value);
	};

	return (
		<Section icon={<Palette className="w-4 h-4 text-primary" />} title={t`Appearance`}>
			<Row
				icon={<Palette className="w-4 h-4 text-primary" />}
				title={t`Theme`}
				subtitle={t`Manage the look and feel of this vault`}
			>
				<div className="w-40 space-y-4">
					<SelectField
						label={t`Mode`}
						value={themeMode}
						onChange={(e) => setThemeMode(e.target.value as ThemeMode)}
					>
						<option value="light">{t`Light`}</option>
						<option value="dark">{t`Dark`}</option>
						<option value="system">{t`System`}</option>
					</SelectField>
					<SelectField
						label={t`Colors`}
						value={palette}
						onChange={(e) => void setPalette(e.target.value as PaletteId)}
					>
						{paletteGroups().flatMap(({ family, ids }) => {
							const options = ids.map((id) => (
								<option key={id} value={id}>
									{PALETTES[id].name}
								</option>
							));
							return family ? (
								<optgroup key={family} label={family}>
									{options}
								</optgroup>
							) : (
								options
							);
						})}
					</SelectField>
				</div>
			</Row>
			<Row
				icon={<ALargeSmall className="w-4 h-4 text-primary" />}
				title={t`Text size`}
				subtitle={t`Manually control the text size shown in the app`}
			>
				<div className="w-40">
					<SelectField
						label={t`Size`}
						value={String(textSize)}
						onChange={(e) =>
							setTextSize(e.target.value === "system" ? "system" : Number(e.target.value))
						}
					>
						<option value="system">{t`System (${systemPercent})`}</option>
						{TEXT_SIZE_STEPS.map((step) => (
							<option key={step} value={String(step)}>
								{percent(step)}
							</option>
						))}
					</SelectField>
				</div>
			</Row>
			<Row
				icon={<Contrast className="w-4 h-4 text-primary" />}
				title={t`Increase contrast`}
				subtitle={t`Stronger text and borders, and no see-through panels`}
			>
				<div className="w-40">
					<SelectField
						label={t`Contrast`}
						value={contrast}
						onChange={(e) => setContrast(e.target.value === "on" ? "on" : "system")}
					>
						<option value="system">{systemContrast ? t`System (on)` : t`System (off)`}</option>
						<option value="on">{t`On`}</option>
					</SelectField>
				</div>
			</Row>
			<Row
				icon={<Languages className="w-4 h-4 text-primary" />}
				title={t`Language`}
				subtitle={t`Use a different language from your system`}
			>
				<div className="w-40">
					<SelectField
						label={t`Language`}
						value={language}
						onChange={(e) => chooseLanguage(e.target.value as Locale | "system")}
					>
						<option value="system">{t`System`}</option>
						{/* Each in its own language, so someone can find theirs whatever is showing. */}
						{(Object.entries(locales) as [Locale, string][]).map(([code, name]) => (
							<option key={code} value={code} lang={code}>
								{name}
							</option>
						))}
					</SelectField>
				</div>
			</Row>
			{hasAutofillToggle && (
				<Row
					icon={<Rows3 className="w-4 h-4 text-primary" />}
					title={t`Autofill menu rows`}
					subtitle={t`Comfortable gives each login two lines; compact fits more.`}
				>
					<div className="w-40">
						<SelectField
							label={t`Rows`}
							value={prefs.autofillDensity}
							onChange={(e) => {
								const next = e.target.value;
								if (!isAutofillDensity(next)) return;
								void (async () => {
									await update("autofillDensity", next);
									await shell.setAutofillDensity?.(next);
								})();
							}}
						>
							<option value="compact">{t`Compact`}</option>
							<option value="comfortable">{t`Comfortable`}</option>
						</SelectField>
					</div>
				</Row>
			)}
			{shell.windowTitleBar && titleBar !== null && (
				<Row
					title={t`Title bar`}
					subtitle={
						!shell.windowTitleBar.live && titleBar !== shell.windowTitleBar.active
							? t`Reopen Bramble to apply this change.`
							: t`Use the system title bar or Bramble's own`
					}
				>
					<div className="w-40">
						<SelectField
							label={t`Style`}
							value={titleBar ? "app" : "system"}
							onChange={(e) => {
								const next = e.target.value === "app";
								const prev = titleBar;
								setTitleBar(next);
								void shell.windowTitleBar?.set(next).catch(() => setTitleBar(prev));
							}}
						>
							<option value="app">{shell.appName || "Bramble"}</option>
							<option value="system">{t`System`}</option>
						</SelectField>
					</div>
				</Row>
			)}
		</Section>
	);
}
