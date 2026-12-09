# @vault/theme

The single source of truth for Bramble's look on every surface (the apps, the browser extension
and the website):

- `theme.css`: the colours (greys that lean blue, light and dark), the tint (a pastel that follows
  the shown vault's colour, Old rose where there is none, used only for links, focus and a few
  marks), the typefaces' names, the radius scale, the pre-mount paint, and the Tailwind v4
  `@theme inline` mapping that turns the CSS variables into utilities (`bg-background`,
  `text-tint-ink`, `font-heading`, ...).
- `fonts.css` and `fonts/`: Inter for text and Nunito for titles, bundled (SIL OFL), so no page
  fetches a font from anywhere else.
- `bramble-glyph.png`: Bramble's glyph, drawn as a mask in the text colour.

```css
@import "tailwindcss";
@import "@vault/theme/theme.css"; /* must come after tailwindcss */
@import "@vault/theme/fonts.css";
```

Change a colour here and it changes everywhere. The apps add their own text size and spacing on
top (packages/core/src/styles/theme.css); the website keeps rem and the browser's zoom. The native
autofill screens can't import CSS, so they carry the same values converted
(AutofillTheme.swift, the Android `values/autofill.xml`), with tests holding them to these.
There is deliberately no build step: it is plain CSS that each consumer's `@tailwindcss/vite`
pipeline inlines.
