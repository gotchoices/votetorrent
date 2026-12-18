/**
 * refusalSummary — one log-safe line saying WHY an engine call refused, for screens whose logs carry
 * fixed tags and tokens only (EditBallot's O-09 rule): never the message itself, only tokens read out
 * of it by fixed patterns. Unlike errorLogSummary (a scrubbed message), nothing the engine wrote as
 * free text reaches the log. Never rendered.
 *
 *   - kind=<Error.name>
 *   - check=<Name>    the schema CHECK that refused the write (Quereus: "CHECK constraint failed: <Name>")
 *   - quereus=<n>     the Quereus error code the engine's rethrow carried
 *   - code=<token>    the error's string `code` (signing and engine refusals route on it)
 *   - at=<Engine.m>   the engine method that threw (the engine rethrow's prefix)
 */
export function refusalSummary(error: unknown): string {
	if (!(error instanceof Error)) return `kind=${typeof error}`;
	const parts: string[] = [`kind=${error.name}`];
	const text = typeof error.message === "string" ? error.message : "";
	const check =
		/CHECK constraint failed: ([A-Za-z_][A-Za-z0-9_]*)/.exec(text)?.[1] ??
		/\b([A-Za-z_][A-Za-z0-9_]*) constraint failed/.exec(text)?.[1];
	if (check) parts.push(`check=${check}`);
	const quereus = /Quereus error \(code (\d+)\)/.exec(text)?.[1];
	if (quereus) parts.push(`quereus=${quereus}`);
	const code = (error as { code?: unknown }).code;
	if (typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) parts.push(`code=${code}`);
	const at = /^([A-Z][A-Za-z]*Engine\.[A-Za-z]+):/.exec(text)?.[1];
	if (at) parts.push(`at=${at}`);
	return parts.join(" ");
}
