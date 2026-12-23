/** Runs once in the server process, before it answers its first request. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { stripInternalHeaders } = await import("./lib/strip-internal-headers");
  stripInternalHeaders();
}
