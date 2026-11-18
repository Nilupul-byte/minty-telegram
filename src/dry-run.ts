// Per-loop DRY_RUN override — lets one loop go live while others stay simulated
// (e.g. mentions/quote-tweets live, poster still dry during a manual-posting period).
// Each loop passes its own override var; falls back to the global DRY_RUN when unset,
// so existing single-flag behavior is unchanged unless an override is explicitly set.
export function resolveDryRun(loopOverride: string | undefined): boolean {
  if (loopOverride !== undefined) return loopOverride === 'true';
  return process.env.DRY_RUN === 'true';
}
