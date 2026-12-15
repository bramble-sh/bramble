#!/usr/bin/env node
// The identity test site: form pages to try identity autofill on, and export files with identities
// in them to import. No dependencies. See README.md here.
//
//   node e2e/identity-site/serve.mjs [port] [folder]
//
// With a folder it serves that folder instead, such as the iOS AutoFill pages in e2e/ios/maestro/site.
// Open http://localhost:<port>/. The cross-site frame page loads its frame from 127.0.0.1, which
// a browser treats as another site, so the same server stands in for both.

import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.argv[3] ? resolve(process.argv[3]) : dirname(fileURLToPath(import.meta.url));
const TYPES = {
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".json": "application/json",
	".csv": "text/csv; charset=utf-8",
	".xml": "application/xml",
	".zip": "application/zip",
	".1pux": "application/octet-stream",
	".1pif": "application/octet-stream",
	".md": "text/plain; charset=utf-8",
};

const server = createServer(async (req, res) => {
	const path = decodeURIComponent(new URL(req.url ?? "/", "http://localhost").pathname);
	const file = normalize(join(root, path.endsWith("/") ? `${path}index.html` : path));
	if (file !== root && !file.startsWith(root + sep)) {
		res.writeHead(403).end();
		return;
	}
	try {
		const body = await readFile(file);
		res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
		res.end(body);
	} catch {
		res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
	}
});

const first = Number(process.argv[2] ?? 8765);
let port = first;
server.on("error", (e) => {
	// Someone else's server on the port: take the next one rather than stopping theirs.
	if (e.code === "EADDRINUSE" && port < first + 20) server.listen(++port, "127.0.0.1");
	else throw e;
});
server.on("listening", () => {
	console.log(`Serving ${root} at http://localhost:${port}/`);
	console.log(`Its cross-site frame comes from http://127.0.0.1:${port}/`);
});
server.listen(port, "127.0.0.1");
