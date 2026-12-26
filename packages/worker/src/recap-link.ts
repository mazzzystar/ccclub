/**
 * Whether other pages still link to the 2026 recaps: through January 31, UTC.
 * The recaps themselves stay where they are.
 */
export function recapLinksShown(): boolean {
  return Date.now() < Date.UTC(2027, 1, 1);
}
