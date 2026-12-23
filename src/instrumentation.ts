/** Runs once in the server process, while it starts. */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  await import("../scripts/strip-internal-headers.cjs");
}
