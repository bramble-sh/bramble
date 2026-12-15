# Built-in site icons

The icons Bramble ships for common sites, and the scripts that build them into
`packages/core/src/entry-icons/pack/`. Design: `docs/entry-icons.md`.

The logos belong to their owners. They are here so people can recognise their own accounts, and
they aren't covered by Bramble's license.

## Files

- `sites.txt`: the sites that should have an icon, by category.
- `icons/<domain>.png`: the icon for each site, 64 px. Fetched or picked by hand.
- `icons-dark/<domain>.png`: a version for the dark theme, only where the normal one doesn't show
  on dark and can't simply be turned white.
- `sources.json`: where each fetched icon came from, and that image's width.
- `hand-pick.txt`: sites whose fetched icon was wrong. `fetch.ts` skips them.
- `overrides.json`: display names (`twitter.com` is "Twitter") and aliases (`x.com` shows
  `twitter.com`'s icon).

## Adding or fixing a site

1. Add the domain to `sites.txt`. Use the site's own domain, never a public suffix: `gov.uk` is
   one, so GOV.UK is `www.gov.uk`. `pack.ts` refuses public suffixes.
2. Run `node scripts/entry-icons/fetch.ts` to fetch whatever has no icon yet, or name domains to
   fetch them again.
3. If the site blocks the script or its icon comes out wrong, save a good square image from the
   site or its press kit as `icons/<domain>.png` (any size, it's scaled to 64 px), remove the
   site from `hand-pick.txt` if it's there, and note the source in `sources.json`.
4. Run `node scripts/entry-icons/pack.ts --preview /tmp/icons.png` and look at the preview: the
   top half is the light theme, the bottom half dark. The script lists anything it left out,
   such as an icon that doesn't show on dark and needs an `icons-dark/` file.
5. Commit `icons/`, `sources.json` and the pack. Images made by sharp carry no metadata; run
   `exiftool -all= -overwrite_original` on any file added by hand.
