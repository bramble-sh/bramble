// Ambient declaration so `tsc` accepts asset imports; the bundler resolves them to URLs.
declare module "*.png" {
	const src: string;
	export default src;
}
declare module "*.webp" {
	const src: string;
	export default src;
}
