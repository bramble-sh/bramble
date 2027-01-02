import { iconTones } from "./entry-icon";
import { themeTokens } from "./theme-tokens";

// Colours reference the --tp-* tokens (./theme-tokens.ts), never literals. The iframe renderer
// (autofill-ui.ts) carries a byte-identical copy for its flat bundle.
export const dropdownStyles = `
			:host {
				display: block;
				color-scheme: light dark;
			}
${themeTokens(".tp-dropdown")}
			.tp-dropdown {
				container-type: inline-size;
				background: var(--tp-surface);
				border: 1px solid var(--tp-border);
				border-radius: 20px;
				/* The iframe menu's, which its frame draws (picker.ts). */
				box-shadow:
					0 16px 36px -14px rgba(0, 0, 0, 0.3),
					0 2px 6px rgba(0, 0, 0, 0.06);
				font-family: system-ui, sans-serif;
				font-size: calc(14px * var(--tp-text-scale, 1));
				color: var(--tp-foreground);
				/* Inherited through the shadow boundary, and it beats color: a page could blank the text. */
				-webkit-text-fill-color: currentcolor;
				text-align: start;
				letter-spacing: normal;
				text-transform: none;
				font-style: normal;
				text-indent: 0;
				/* The content script lowers this to the larger viewport gap; 380px is the design cap
				   and the value used when no position has been written yet. */
				max-height: var(--tp-max-height, calc(380px * var(--tp-text-scale, 1)));
				overflow-y: auto;
				overscroll-behavior: contain;
				margin: 0;
				padding: 6px;
				box-sizing: border-box;
				transform-origin: top center;
			}
			.tp-dropdown.tp-animate {
				animation: tp-unfold 0.16s cubic-bezier(0.2, 0.8, 0.2, 1) both;
			}
			:host(.tp-above) .tp-dropdown {
				transform-origin: bottom center;
			}
			:host(.tp-above) .tp-dropdown.tp-animate {
				animation-name: tp-unfold-up;
			}
			/* Generic families only, buttons included: a page's own @font-face can claim any font name. */
			button {
				font-family: inherit;
			}
			.tp-item {
				position: relative;
				box-sizing: border-box;
				padding: 9px 10px;
				cursor: pointer !important;
				display: flex;
				align-items: center;
				gap: 12px;
				border-radius: 14px;
				transition: background 0.12s ease;
				-webkit-tap-highlight-color: transparent;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-item:hover {
					background: var(--tp-fill);
				}
			}
			/* The row the keys are on, as the app marks its open entry: the fill, and a bar in the tint,
			   since the fill alone is too faint to see. */
			.tp-item.tp-active {
				background: var(--tp-fill);
			}
			.tp-item.tp-active::before {
				content: "";
				position: absolute;
				inset-inline-start: 0;
				top: 12px;
				bottom: 12px;
				width: 3px;
				border-radius: 999px;
				background: var(--tp-ink);
			}
			.tp-avatar {
				width: 36px;
				height: 36px;
				border-radius: 999px;
				display: flex;
				align-items: center;
				justify-content: center;
				font-size: calc(13px * var(--tp-text-scale, 1));
				font-weight: 600;
				flex-shrink: 0;
				letter-spacing: 0.2px;
				background: var(--tp-fill);
				color: var(--tp-foreground);
			}
			/* An entry's own colour, picked from its name by iconFor as the app picks it. */
${iconTones()}
			.tp-avatar-locked {
				color: var(--tp-muted);
			}
			.tp-avatar-locked svg {
				width: 20px;
				height: 20px;
			}
			/* Vault text is generated content, which the page's find and selection don't reach. */
			[data-tp-text]::before {
				content: attr(data-tp-text);
			}
			.tp-text {
				display: flex;
				flex-direction: column;
				min-width: 0;
				flex: 1;
			}
			.tp-name {
				font-weight: 600;
				font-size: calc(16px * var(--tp-text-scale, 1));
				white-space: nowrap;
				overflow: hidden;
				text-overflow: ellipsis;
				color: var(--tp-foreground);
				line-height: 1.3;
				unicode-bidi: plaintext;
			}
			/* Comfortable rows give the title the full row and let it take a second line when it
			   needs one, so a distinguishing suffix is not the part that gets clipped. */
			.tp-item:not(.tp-item-compact) .tp-name {
				white-space: normal;
				display: -webkit-box;
				-webkit-line-clamp: 2;
				-webkit-box-orient: vertical;
				overflow-wrap: anywhere;
			}
			.tp-user {
				color: var(--tp-muted);
				font-size: calc(13.5px * var(--tp-text-scale, 1));
				white-space: nowrap;
				overflow: hidden;
				text-overflow: ellipsis;
				margin-top: 2px;
				line-height: 1.3;
				unicode-bidi: plaintext;
			}
			/* A name or address keeps its own reading order (plaintext); in a right-to-left menu it still
			   sits on the right, beside its icon. */
			[dir="rtl"] :is(.tp-name, .tp-user) {
				text-align: right;
			}
			.tp-badge {
				font-size: calc(11px * var(--tp-text-scale, 1));
				font-weight: 600;
				letter-spacing: 0.2px;
				padding: 3px 8px;
				border-radius: 999px;
				color: var(--tp-muted);
				background: var(--tp-fill);
				transition: opacity 0.08s ease;
			}
			/* The trailing slot. The carried badge and the open action share one cell and swap on
			   hover or row highlight, the way the vault list's rows do, so the right edge never
			   moves. Touch has no hover to swap on, so both stay visible there. */
			.tp-trail {
				margin-inline-start: auto;
				flex-shrink: 0;
				display: grid;
				place-items: center end;
			}
			.tp-trail > * {
				grid-area: 1 / 1;
			}
			.tp-item.tp-active .tp-badge {
				opacity: 0;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-item:hover .tp-badge {
					opacity: 0;
				}
			}
			/* Compact rows are one line: a text badge ("Hier verwendet", 102px) leaves the name
			   almost nothing at 320px. A dot keeps the meaning (and the title/accessible text)
			   without stealing the width; normal rows keep the words. */
			.tp-item-compact .tp-badge {
				width: 8px;
				height: 8px;
				padding: 0;
				border-radius: 999px;
				font-size: 0;
				color: transparent;
				background: var(--tp-muted);
			}
			.tp-open {
				display: flex;
				align-items: center;
				justify-content: center;
				width: 28px;
				height: 28px;
				padding: 0;
				border: 0;
				border-radius: 999px;
				background: transparent;
				color: var(--tp-muted);
				cursor: pointer !important;
				opacity: 0;
				pointer-events: none;
				transition: opacity 0.1s ease, background 0.12s ease, color 0.12s ease;
			}
			.tp-open:focus-visible {
				opacity: 1;
				pointer-events: auto;
				color: var(--tp-foreground);
			}
			.tp-item.tp-active .tp-open {
				opacity: 1;
				pointer-events: auto;
				transition-delay: 0.04s;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-item:hover .tp-open {
					opacity: 1;
					pointer-events: auto;
					transition-delay: 0.04s;
				}
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-item:hover .tp-open {
					color: var(--tp-foreground);
				}
				.tp-open:hover {
					background: var(--tp-fill);
				}
			}
			@media (hover: none) {
				.tp-trail {
					display: flex;
					align-items: center;
					gap: 4px;
				}
				.tp-badge,
				.tp-open {
					opacity: 1;
				}
				.tp-open {
					pointer-events: auto;
				}
			}
			.tp-open svg {
				width: 15px;
				height: 15px;
			}
			.tp-launch {
				margin-inline-start: auto;
				flex-shrink: 0;
				display: flex;
				align-items: center;
				color: var(--tp-muted);
				transition: color 0.12s ease;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-item:hover .tp-launch {
					color: var(--tp-foreground);
				}
			}
			/* A small button under the rows: a faint wash that deepens on hover, as a row's does, and its
			   words in the tint, as the app's links are. The divider above it is its own line, as far
			   above the button as the list's padding is below it, so the label sits as far from the
			   divider as from the menu's edge. */
			.tp-new-login {
				position: relative;
				display: flex;
				align-items: center;
				gap: 6px;
				width: 100%;
				margin: 7px 0 0;
				padding: 7px 10px;
				border: 0;
				border-radius: 12px;
				background: color-mix(in oklab, var(--tp-foreground) 5%, transparent);
				color: var(--tp-ink);
				font: inherit;
				font-size: calc(13.5px * var(--tp-text-scale, 1));
				font-weight: 500;
				text-align: start;
				cursor: pointer;
				transition: background 0.12s ease, color 0.12s ease;
				-webkit-tap-highlight-color: transparent;
			}
			.tp-new-login::before {
				content: "";
				position: absolute;
				top: -7px;
				inset-inline-start: 0;
				inset-inline-end: 0;
				border-top: 1px solid var(--tp-border);
			}
			.tp-new-login:focus-visible {
				outline: 2px solid var(--tp-ink);
				outline-offset: -2px;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-new-login:hover {
					background: var(--tp-fill);
				}
			}
			.tp-avatar-suggest {
				color: var(--tp-foreground);
			}
			.tp-avatar-suggest svg {
				width: 20px;
				height: 20px;
			}
			.tp-avatar-alias {
				color: var(--tp-foreground);
			}
			.tp-avatar-alias svg {
				width: 20px;
				height: 20px;
			}
			.tp-alias-busy {
				opacity: 0.75;
				cursor: default;
			}
			.tp-alias-error .tp-user {
				color: var(--tp-danger, #dc2626);
			}
			.tp-spin {
				animation: tp-spin 0.9s linear infinite;
			}
			@keyframes tp-spin {
				to {
					transform: rotate(360deg);
				}
			}
			.tp-suggest-pw {
				font-family: monospace;
				font-size: calc(14px * var(--tp-text-scale, 1));
				letter-spacing: 0.5px;
			}
			/* The note under a capped list. Not a row: no hover, no key target. */
			.tp-more {
				padding: 6px 10px 4px;
				text-align: center;
				font-size: calc(11px * var(--tp-text-scale, 1));
				line-height: 1.3;
				color: var(--tp-muted);
			}
			.tp-fills {
				padding: 6px 10px 4px;
				font-size: calc(11px * var(--tp-text-scale, 1));
				line-height: 1.3;
				color: var(--tp-muted);
			}
			/* The keyboard fallback when the picker cannot vouch for a click. */
			.tp-hint {
				padding: 8px 12px;
				color: var(--tp-muted);
				font-size: calc(12px * var(--tp-text-scale, 1));
			}
			.tp-regenerate {
				margin-inline-start: auto;
				flex-shrink: 0;
				display: flex;
				align-items: center;
				justify-content: center;
				width: 32px;
				height: 32px;
				padding: 0;
				border: 0;
				border-radius: 999px;
				background: transparent;
				color: var(--tp-muted);
				cursor: pointer !important;
				transition: background 0.12s ease, color 0.12s ease;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-regenerate:hover {
					background: var(--tp-fill);
					color: var(--tp-foreground);
				}
			}
			/* Compact: one line per entry, with a small monogram so the row still reads as Bramble.
			   The old avatar-less version was faster to scan but felt like a debug list. */
			.tp-item-compact {
				padding: 8px 10px;
				gap: 8px;
				min-height: 54px;
			}
			.tp-avatar-compact {
				width: 28px;
				height: 28px;
				font-size: calc(11px * var(--tp-text-scale, 1));
			}
			.tp-text-compact {
				flex-direction: row;
				align-items: baseline;
				gap: 0;
			}
			.tp-text-compact .tp-name {
				font-size: calc(14.5px * var(--tp-text-scale, 1));
			}
			.tp-text-compact .tp-user {
				font-size: calc(12.5px * var(--tp-text-scale, 1));
				margin: 0;
				min-width: 0;
			}
			.tp-text-compact .tp-user::before {
				content: "·";
				margin: 0 6px;
				opacity: 0.55;
			}
			.tp-text-compact .tp-user:empty::before {
				content: none;
			}
			.tp-item-compact + .tp-item-compact {
				margin-top: 2px;
			}
			/* One vault's rows once several are open: its name over them, and a wash of its colour. */
			.tp-vault {
				padding: 4px;
				border-radius: 14px;
				background: var(--tp-wash);
			}
			.tp-vault + * {
				margin-top: 6px;
			}
			.tp-vault + .tp-new-login {
				margin-top: 13px;
			}
			.tp-vault-name {
				padding: 5px 8px 4px;
				font-size: calc(12px * var(--tp-text-scale, 1));
				font-weight: 600;
				line-height: 1.3;
				white-space: nowrap;
				overflow: hidden;
				text-overflow: ellipsis;
				unicode-bidi: plaintext;
				color: var(--tp-ink);
			}
			.tp-vault .tp-item {
				border-radius: 11px;
			}
			/* The quiet text is made for the menu's own background: a step darker, it reads on the wash. */
			.tp-vault :is(.tp-user, .tp-badge, .tp-open) {
				color: color-mix(in oklab, var(--tp-foreground) 40%, var(--tp-muted));
			}
			@keyframes tp-unfold {
				from {
					opacity: 0;
					transform: translateY(-6px) scale(0.985);
				}
				to {
					opacity: 1;
					transform: none;
				}
			}
			@keyframes tp-unfold-up {
				from {
					opacity: 0;
					transform: translateY(6px) scale(0.985);
				}
				to {
					opacity: 1;
					transform: none;
				}
			}
			@media (prefers-reduced-motion: reduce) {
				.tp-dropdown.tp-animate {
					animation: none;
				}
			}
			@media (forced-colors: active) {
				.tp-dropdown {
					background: Canvas;
					border-color: CanvasText;
					box-shadow: none;
				}
				.tp-item { color: CanvasText; }
				.tp-vault { background: Canvas; border: 1px solid CanvasText; }
				.tp-item.tp-active { outline: 2px solid Highlight; outline-offset: -2px; }
				.tp-avatar { border: 1px solid CanvasText; }
				.tp-badge {
					--tp-badge-dot-bg: CanvasText;
					background: Canvas;
					color: CanvasText;
					border: 1px solid CanvasText;
				}
			}
			/* The menu can be as narrow as 152px at 200% zoom on a 320px screen. The avatar and
			   the text badge are the first things to go: the entry name is the identifier. */
			@container (max-width: 320px) {
				.tp-badge {
					width: 8px;
					height: 8px;
					padding: 0;
					border-radius: 999px;
					font-size: 0;
					color: transparent;
					background: var(--tp-badge-dot-bg, var(--tp-muted));
				}
			}
			@container (max-width: 260px) {
				.tp-text-compact { flex-direction: column; align-items: stretch; }
				.tp-text-compact .tp-user { margin-top: 2px; }
				.tp-text-compact .tp-user::before { content: none; }
			}
			@container (max-width: 220px) {
				.tp-item { padding: 8px; gap: 8px; }
				.tp-avatar { display: none; }
			}
`;
