import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { ChevronDown, TriangleAlert } from "lucide-react";
import { useId } from "react";
import { Button } from "../../components/ui/button";
import { cn } from "../../components/ui/utils";
import { useHealthDisclosure, useVaultHealth } from "../../hooks/useVaultHealth";
import { AcceptRisk } from "./AcceptRisk";
import { HealthRow, LoginRow } from "./HealthRow";

/** One login's open warnings during a review, each with its own Accept risk. */
export function Findings({ id }: { id: string }) {
	const { t } = useLingui();
	const { report, scores } = useVaultHealth();
	const [open, setOpen] = useHealthDisclosure(`review:findings:${id}`, true);
	const [expanded, setExpanded] = useHealthDisclosure(`review:peers:${id}`, false);
	const body = useId();
	const peers = useId();
	const breached = report.breachedIds.has(id);
	const weak = report.weakIds.has(id);
	const reuse = report.reusedIds.has(id);
	const group = report.groups.get(id);
	const members = group === undefined ? undefined : report.members.get(group);
	const count = Number(breached) + Number(weak) + Number(reuse);
	if (!count) return null;
	const score = scores.get(id);
	const grade = score === 0 ? t`Very weak` : score === 2 ? t`Fair` : t`Weak`;
	const title = breached ? t`Breached password` : reuse ? t`Reused password` : t`Weak password`;
	const grouped = members && members.length > 1;
	return (
		<div className="text-left text-sm tracking-tight rounded-[20px] bg-foreground/5 px-3 @[421px]:px-4 py-1.5">
			<Button
				variant="ghost"
				size="none"
				className={cn(
					"w-full min-h-[44px] tracking-tight text-sm text-left justify-start font-semibold",
					breached ? "text-destructive" : "text-warning",
				)}
				aria-expanded={open}
				aria-controls={body}
				onClick={() => setOpen(!open)}
			>
				<TriangleAlert aria-hidden className="size-[18px]" />
				<span>{title}</span>
				{!open && count > 1 && (
					<span className="rounded-full bg-muted text-muted-foreground text-xs px-2 py-0.5">
						<Plural value={count - 1} one="+# more" other="+# more" />
					</span>
				)}
				<ChevronDown
					className={cn(
						"ml-auto size-4 text-muted-foreground motion-safe:transition-transform",
						open && "rotate-180",
					)}
				/>
			</Button>
			<div id={body} hidden={!open} className="@[461px]:pl-6 divide-y divide-border pb-1">
				{breached && (
					<div className="flex items-center justify-between min-h-11 gap-2">
						<Trans>In a known data breach</Trans>
						<AcceptRisk target={{ risk: "breached", ids: [id] }} />
					</div>
				)}
				{reuse &&
					(grouped ? (
						<div>
							<HealthRow
								compact
								target={{ risk: "reused", ids: members, group: true }}
								expanded={expanded}
								controls={peers}
								onClick={() => setExpanded(!expanded)}
							>
								<span className="text-[0.75rem] @[381px]:text-sm tracking-tight">
									<Plural
										value={members.length - 1}
										one="Also used by # other login"
										other="Also used by # other logins"
									/>
								</span>
							</HealthRow>
							<div id={peers} hidden={!expanded} className="border-t border-border">
								{expanded && (
									<ul>
										{members.map(
											(peer) =>
												peer !== id && (
													<LoginRow
														key={peer}
														id={peer}
														target={{ risk: "reused", ids: [peer] }}
														compact
													/>
												),
										)}
									</ul>
								)}
							</div>
						</div>
					) : (
						<div className="flex items-center justify-between min-h-11">
							<Trans>Last login to review</Trans>
							<AcceptRisk target={{ risk: "reused", ids: [id] }} />
						</div>
					))}
				{weak && (
					<div className="flex gap-2 items-center min-h-11 justify-between">
						<span>
							{breached || reuse ? t`Weak password` : t`Strength`}
							{(score !== 1 || !(breached || reuse)) && ` · ${grade}`}
						</span>
						<AcceptRisk target={{ risk: "weak", ids: [id] }} />
					</div>
				)}
			</div>
		</div>
	);
}
