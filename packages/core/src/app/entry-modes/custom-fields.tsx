import { Trans, useLingui } from "@lingui/react/macro";
import { Eye, EyeOff, X } from "lucide-react";
import { useFieldArray, useFormContext } from "react-hook-form";
import type { CustomField } from "../../hooks/useVault";
import { Button } from "../components/ui/button";
import { FormSectionAdd, FormSectionHeading } from "../components/ui/form-section";
import { SelectField } from "../components/ui/select-field";
import { TextField } from "../components/ui/text-field";
import { useRevealState } from "../hooks/useRevealState";
import { DetailField, DetailValue, LargeTypeButton, NumberedChars } from "./DetailField";

/** Form-side shape of a custom field: the persisted `hidden` boolean becomes a "text"/"password" type. */
export interface CustomFieldFormValue {
	key: string;
	value: string;
	type: "text" | "password";
}

/** Top-level form-values key for custom fields, shared by the editor and every mode host. */
export const CUSTOM_FIELDS_NAME = "customFields";

/** Map persisted custom fields to their form-side shape. */
export function customFieldsToForm(fields: CustomField[] | undefined): CustomFieldFormValue[] {
	return (fields ?? []).map((f) => ({
		key: f.key,
		value: f.value,
		type: f.hidden ? "password" : "text",
	}));
}

/** Collapse form values to persisted custom fields, dropping unnamed rows. Returns undefined when empty. */
export function formToCustomFields(
	values: CustomFieldFormValue[] | undefined,
): CustomField[] | undefined {
	const out: CustomField[] = [];
	for (const f of values ?? []) {
		const key = f.key.trim();
		if (!key) continue;
		out.push({ key, value: f.value, ...(f.type === "password" ? { hidden: true } : {}) });
	}
	return out.length > 0 ? out : undefined;
}

/** Quick-copy actions for a vault-list row (fields with a value only). */
export function customFieldsCopyItems(
	fields: CustomField[] | undefined,
): { label: string; value: string }[] {
	return (fields ?? []).filter((f) => f.value).map((f) => ({ label: f.key, value: f.value }));
}

/** Searchable text contributed by custom fields (keys + values). */
export function customFieldsSearchText(fields: CustomField[] | undefined): string {
	return (fields ?? []).map((f) => `${f.key} ${f.value}`).join(" ");
}

/** Custom-fields editor, shared by every mode's form. Must render inside the host's <FormProvider>. */
export function CustomFieldsEditor() {
	const { register, control, watch } = useFormContext();
	const { t } = useLingui();
	const [shown, setShown] = useRevealState<Record<string, boolean>>({});
	const { fields, append, remove } = useFieldArray({ control, name: CUSTOM_FIELDS_NAME });

	return (
		<div>
			<FormSectionHeading
				title={<Trans>Custom fields</Trans>}
				action={
					<FormSectionAdd onClick={() => append({ key: "", value: "", type: "text" })}>
						<Trans>Add field</Trans>
					</FormSectionAdd>
				}
			/>

			{fields.length > 0 ? (
				<div className="divide-y divide-border/50">
					{fields.map((field, index) => {
						const type = watch(`${CUSTOM_FIELDS_NAME}.${index}.type`);
						const isShown = shown[field.id] ?? false;
						return (
							<div key={field.id} className="py-4 first:pt-0 last:pb-0 space-y-3">
								<div className="flex gap-2 items-start">
									<div className="flex-1">
										<TextField
											label={t`Field name`}
											type="text"
											{...register(`${CUSTOM_FIELDS_NAME}.${index}.key`)}
										/>
									</div>
									<div className="w-32">
										<SelectField
											label={t`Type`}
											{...register(`${CUSTOM_FIELDS_NAME}.${index}.type`)}
										>
											<option value="text">{t`Visible`}</option>
											<option value="password">{t`Hidden`}</option>
										</SelectField>
									</div>
									<Button
										variant="ghost"
										size="none"
										onClick={() => remove(index)}
										className="mt-2.5 shrink-0 p-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
										aria-label={t`Remove field`}
									>
										<X className="w-4 h-4" />
									</Button>
								</div>
								<TextField
									label={t`Value`}
									type={type === "password" && !isShown ? "password" : "text"}
									autoComplete="off"
									endAdornment={
										type === "password" ? (
											<Button
												variant="ghost"
												size="none"
												onClick={() => setShown((s) => ({ ...s, [field.id]: !isShown }))}
												className="p-1.5 rounded-md"
												aria-label={isShown ? t`Hide value` : t`Show value`}
											>
												{isShown ? (
													<EyeOff className="w-3.5 h-3.5" />
												) : (
													<Eye className="w-3.5 h-3.5" />
												)}
											</Button>
										) : undefined
									}
									{...register(`${CUSTOM_FIELDS_NAME}.${index}.value`)}
								/>
							</div>
						);
					})}
				</div>
			) : (
				<p className="text-xs text-muted-foreground">
					<Trans>
						Add custom fields to store additional information like security questions, billing
						postal codes, account numbers, etc.
					</Trans>
				</p>
			)}
		</div>
	);
}

interface CustomFieldsDetailProps {
	fields: CustomField[];
	copied: string | null;
	copy: (label: string, value: string) => void;
}

/** Read-only render of an entry's custom fields in its detail view. */
export function CustomFieldsDetail({ fields, copied, copy }: CustomFieldsDetailProps) {
	const { t } = useLingui();
	const [shown, setShown] = useRevealState<Record<number, boolean>>({});
	return (
		<>
			{fields.map((field, index) => {
				const isShown = shown[index] ?? false;
				const masked = field.hidden && !isShown;
				return (
					<DetailField
						// biome-ignore lint/suspicious/noArrayIndexKey: read-only static list, no stable id
						key={`${field.key}-${index}`}
						label={field.key}
						copied={copied}
						copyName={field.key}
						onCopy={() => copy(field.key, field.value)}
						extraAction={
							field.hidden ? (
								<>
									<LargeTypeButton label={field.key} value={field.value} />
									<Button
										variant="ghost"
										size="none"
										onClick={() => setShown((s) => ({ ...s, [index]: !isShown }))}
										className="p-1.5"
										aria-label={isShown ? t`Hide value` : t`Show value`}
									>
										{isShown ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
									</Button>
								</>
							) : undefined
						}
					>
						<DetailValue mono={field.hidden} wrap={field.hidden && !masked}>
							{masked ? (
								"•".repeat(Math.min(field.value.length, 16))
							) : field.hidden && field.value ? (
								<NumberedChars value={field.value} />
							) : (
								field.value || "-"
							)}
						</DetailValue>
					</DetailField>
				);
			})}
		</>
	);
}
