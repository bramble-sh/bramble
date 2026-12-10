// How a parse that failed is told to the user: shared by the page and the import worker.

/** The parse broke down without a parser's word on the file: its worker stopped, or a runtime limit was hit. */
export class ParseCrashed extends Error {}

/** A parser refuses a file with a plain Error that says what's wrong; anything else (V8's "Map
 *  maximum size exceeded" on a file with too many items) says nothing a user can act on. */
export function asParseFailure(err: unknown): Error {
	return err instanceof Error && err.constructor === Error
		? err
		: new ParseCrashed("the file couldn't be parsed");
}
