/**
 * prompt-layout.ts - the geometry of the chat composer's text field.
 *
 * Pure so it can be unit tested: the component measures the wrapped text height
 * (`contentHeight`, from an off-screen mirror) and asks for the field height,
 * whether it is still a single line, and whether the platform may scroll it.
 *
 * One line keeps the fixed 22pt line box that centres the placeholder in the
 * 36pt pill; as soon as the text wraps the field drops the explicit lineHeight
 * (Android clips/bias the first line of a scrolling multiline input otherwise)
 * and grows by the measured text height up to `maxRows` lines before scrolling.
 */

/** Font size of the composer field (matches `text-[16px]`). */
export const PROMPT_FONT_SIZE = 16;

/** One line box: 16 × 1.375, the height the buttons are aligned to. */
export const PROMPT_LINE_HEIGHT = PROMPT_FONT_SIZE * 1.375;

export interface PromptFieldLayout {
  /** Still one visual line: keep the explicit line box and centre the text. */
  singleLine: boolean;
  /** Height of the text area itself (padding is added by the component). */
  height: number;
  /** False while the text fits: the field must not scroll at all. */
  scrollEnabled: boolean;
}

/**
 * @param contentHeight measured height of the text at the field's width.
 * @param maxRows lines the pill grows to before it starts scrolling.
 */
export function promptFieldLayout(contentHeight: number, maxRows: number): PromptFieldLayout {
  const measured = Number.isFinite(contentHeight) && contentHeight > 0 ? contentHeight : PROMPT_LINE_HEIGHT;
  const cap = Math.max(1, maxRows) * PROMPT_LINE_HEIGHT;
  const singleLine = measured <= PROMPT_LINE_HEIGHT * 1.5;
  return {
    singleLine,
    height: Math.min(cap, Math.max(PROMPT_LINE_HEIGHT, measured)),
    // Only wrapped content that outgrew the cap scrolls; a single line never does.
    scrollEnabled: !singleLine && measured > cap,
  };
}

/**
 * Whether the composer renders the card layout (attachment chips above the
 * field, buttons on their own row) instead of the single-row pill.
 *
 * Attachments always force the card: stacking the chips inside the pill pushed
 * the text row out of the capsule. Wrapped text only switches when the consumer
 * opted into the adaptive layout — a capsule keeps growing downwards instead.
 */
export function promptExpanded(
  layout: "adaptive" | "capsule",
  multiline: boolean,
  attachmentCount: number,
): boolean {
  if (attachmentCount > 0) return true;
  return layout === "adaptive" && multiline;
}
