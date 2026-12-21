/**
 * Whether the transcript should keep following new content.
 *
 * The list is inverted (offset 0 is the newest row) and it carries
 * `maintainVisibleContentPosition`, so the offset also moves when rows are
 * inserted or a cell grows — without any finger on the screen. Treating every
 * offset change as "the reader scrolled away" made 「回到最新」 appear while the
 * transcript sat at its bottom.
 *
 * The opposite mistake is just as bad: pulling the view back to 0 during a
 * gesture makes the list refuse to scroll up. So:
 *  - a finger (drag or its momentum) alone decides that the reader left the bottom;
 *  - being near the bottom always resumes following;
 *  - layout drift is corrected only when nobody is touching the list.
 */

/** Distance from the newest row that still counts as "at the bottom". */
export const FOLLOW_THRESHOLD_PX = 56;

/** A gesture in progress, or one that just ended. */
export interface FollowState {
  /** Whether the list is currently pinned to the newest row. */
  following: boolean;
  /** True while a finger drags the list or its momentum is still running. */
  interacting: boolean;
  /** `contentOffset.y`; 0 is the newest row in an inverted list. */
  offsetY: number;
}

/**
 * Following state after a scroll event.
 *
 * `settle` is for the end of a gesture: the reader's final position decides, so
 * `interacting` no longer matters and nothing gets snapped back.
 */
export function followAfterScroll(
  state: FollowState,
  options: { settle?: boolean; threshold?: number } = {},
): boolean {
  const threshold = options.threshold ?? FOLLOW_THRESHOLD_PX;
  if (state.offsetY <= threshold) return true;
  if (options.settle === true) return false;
  if (state.interacting) return false;
  // Layout moved the list while nobody was touching it: keep following.
  return state.following;
}

/** Pull the view back only for a layout-induced offset, never mid-gesture. */
export function shouldSnapBack(state: FollowState, threshold: number = FOLLOW_THRESHOLD_PX): boolean {
  return state.following && !state.interacting && state.offsetY > threshold;
}
