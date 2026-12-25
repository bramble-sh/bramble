# Identity test site

Pages to try identity autofill on, and export files with identities in them to try importing. Every
person in them is made up. `../extension/identity-site.spec.ts` walks the same pages with the built
extension, so what each page's "Expect" box says is checked.

```sh
node e2e/identity-site/serve.mjs        # then open http://localhost:8765/
```

The server takes the next free port if 8765 is taken, and needs nothing installed. The frame page
loads its frame from `127.0.0.1`, which the browser treats as a different site from `localhost`.

To try it by hand:

1. Build the extension (`pnpm --filter @vault/platform-extension build:chromium`) and load
   `clients/extension/dist-chromium` unpacked.
2. Turn identities on: ⌘⇧⌥F (Ctrl+Shift+Alt+F) in the popup opens the flags panel; switch on
   `identityEntries`.
3. Import `imports/keepass.xml` with the KeePass (XML) card. It brings the three people the pages
   use: Jane (Toronto), Max (Berlin) and Taro (Tokyo).
4. Open the pages from the index. Each says what should happen.

The other files in `imports/` each try one importer's identity mapping; the index says what should
arrive from each.
