import { Trans, useLingui } from "@lingui/react/macro";
import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { EntryType } from "../../hooks/useVault";
import { useModeList } from "../entry-modes/use-mode-list";
import { Button } from "./ui/button";
import { useMenuPlacement } from "./ui/menu-placement";

interface AddDropdownProps {
	onCreate: (type: EntryType) => void;
	/** The empty vault's "Add your first item": a full-width button, its menu as wide. */
	first?: boolean;
}

export function AddDropdown({ onCreate, first = false }: AddDropdownProps) {
	const { t } = useLingui();
	const modes = useModeList();
	const [isOpen, setIsOpen] = useState(false);
	const dropdownRef = useRef<HTMLDivElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	const side = useMenuPlacement(isOpen, dropdownRef, menuRef);

	useEffect(() => {
		function handleClickOutside(event: MouseEvent) {
			if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
				setIsOpen(false);
			}
		}

		document.addEventListener("mousedown", handleClickOutside);
		return () => document.removeEventListener("mousedown", handleClickOutside);
	}, []);

	const handleItemClick = (type: EntryType) => {
		setIsOpen(false);
		onCreate(type);
	};

	return (
		<div className={first ? "relative w-full" : "relative"} ref={dropdownRef}>
			{first ? (
				<Button
					variant="primary"
					size="lg"
					fullWidth
					onClick={() => setIsOpen(!isOpen)}
					aria-expanded={isOpen}
					className="text-sm"
				>
					<Plus className="w-4 h-4" />
					<Trans>Add your first item</Trans>
				</Button>
			) : (
				<Button
					variant="primary"
					size="none"
					onClick={() => setIsOpen(!isOpen)}
					aria-label={t`Add New`}
					aria-expanded={isOpen}
					// As tall as the search beside it. "New" is the visible word, in the accessible name too.
					className="flex items-center gap-1 h-full ps-2.5 pe-3.5 py-1 pointer-coarse:py-2 text-sm font-semibold"
				>
					<Plus className="w-4 h-4" strokeWidth={2.4} />
					<span>
						<Trans>New</Trans>
					</span>
				</Button>
			)}

			{isOpen && (
				// 16rem, so it widens with the text; never past the window. The first item's is as wide
				// as its button.
				<div
					ref={menuRef}
					className={`absolute ${side} ${first ? "inset-x-0" : "inset-e-0 w-[16rem]"} max-w-[calc(100vw_-_2rem)] rounded-xl border border-border bg-popover p-1 shadow-xl shadow-black/15 overflow-hidden z-50 text-start`}
				>
					{modes.map((mode) => {
						const Icon = mode.icon;
						return (
							<button
								type="button"
								key={mode.type}
								onClick={() => handleItemClick(mode.type)}
								// Tighter under the first item's button, so it and its menu fit the popup together.
								className={`w-full flex items-start gap-3 px-4 ${first ? "py-2" : "py-3"} hover:bg-muted transition-colors text-start rounded-lg focus-visible:-outline-offset-2`}
							>
								<div className="icon-sized flex items-center justify-center w-8 h-8 rounded-lg bg-primary/10 mt-0.5 shrink-0">
									<Icon className="w-4 h-4 text-primary" />
								</div>
								<div className="flex-1 min-w-0">
									<p className="text-sm">{mode.label}</p>
									<p className="text-xs text-muted-foreground">{mode.description}</p>
								</div>
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
}
