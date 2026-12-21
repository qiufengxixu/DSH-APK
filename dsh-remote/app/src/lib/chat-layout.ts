/**
 * Reserve readable message space while allowing short boards to size to content.
 *
 * The cap must NOT depend on the board's own measured height: it used to take
 * the whole footer height as `controls`, so a taller board shrank the cap, which
 * shrank the board, which grew the cap again — a measure/layout oscillation that
 * made a 10-task session crawl. `header` plus a share of the viewport is stable.
 */
export function taskPanelMaxHeight(viewport: number, header: number): number {
  const available = Math.max(0, viewport - Math.max(0, header));
  // ~2.5 capsules of the 400dp ceiling: enough to follow a plan, never so much
  // that the conversation disappears behind it.
  return Math.max(96, Math.min(400, available * 0.4));
}
