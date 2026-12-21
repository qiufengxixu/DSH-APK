import { ModelIcon, VoiceIcon } from '../common/icons';
import { type ReactNode, type Ref, useEffect, useRef, useState } from "react";
import {
  Pressable,
  StyleSheet,
  TextInput,
  type TextInputInstance,
  type TextInputProps,
  View,
  type ViewInstance,
} from "react-native";
import { Text } from '../../primitives/text';
import Animated, {
  FadeIn,
  LinearTransition,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
} from "react-native-reanimated";
import { useResolveClassNames } from "uniwind";
import { usePresence } from "../../hooks/use-presence";
import { useReducedMotionPreference } from "../../hooks/use-reduced-motion";
import {
  ArrowUpGlyph,
  CrossGlyph,
  PlusGlyph,
  StopGlyph,
} from "../../primitives/agent-icons";
import { type IconSource, renderIcon } from "../../primitives/render-icon";
import { RiseIn } from "../../primitives/rise-in";
import { SPRING_LAYOUT, SPRING_PRESS, SPRING_SWAP } from "../../styles/motion";
import { PROMPT_FONT_SIZE, PROMPT_LINE_HEIGHT, promptExpanded, promptFieldLayout } from "../../lib/prompt-layout";
import { rgba } from "../../lib/appearance";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../menu/menu";

export type PromptModel = {
  value: string;
  label: string;
  description?: string;
  icon?: IconSource;
  disabled?: boolean;
};

export type PromptAction = {
  value: string;
  label: string;
  description?: string;
  icon?: IconSource;
  disabled?: boolean;
};

export type PromptAttachment = {
  id: string;
  label: string;
  /** A thumbnail or file icon. */
  icon?: IconSource;
};

const FONT_SIZE = PROMPT_FONT_SIZE;
/** One line box: font size × 1.375, the height the buttons are aligned to. */
const LINE_HEIGHT = PROMPT_LINE_HEIGHT;
const BUTTON = 36;
/** Between the field and each of its buttons: the tightest a 360dp thumb allows. */
const ROW_GAP = 2;
/**
 * (BUTTON - LINE_HEIGHT) / 2: one line plus symmetric padding is exactly the
 * button height, so the text box, the buttons and the pill share one centre.
 */
const FIELD_PADDING = (BUTTON - LINE_HEIGHT) / 2;
const SURFACE_PADDING = 6;
const INLINE_INSET = 6;
const WIDE_INSET = 10;
const GLIDE = LinearTransition.springify()
  .stiffness(SPRING_LAYOUT.stiffness)
  .damping(SPRING_LAYOUT.damping)
  .mass(SPRING_LAYOUT.mass);

/** Progress runs 0 (arriving) → 1 (resting) → 2 (leaving), with a small scale. */
function SwapIcon({
  appear,
  exiting,
  reduce,
  children,
}: {
  appear: boolean;
  exiting: boolean;
  reduce: boolean;
  children: ReactNode;
}) {
  const progress = useSharedValue(appear && !reduce ? 0 : 1);
  useEffect(() => {
    const target = exiting ? 2 : 1;
    progress.value = reduce ? target : withSpring(target, SPRING_SWAP);
  }, [exiting, progress, reduce]);
  const style = useAnimatedStyle(() => {
    const away = Math.abs(1 - progress.value);
    return {
      opacity: Math.max(0, 1 - away),
      transform: reduce ? [] : [{ scale: 1 - away * 0.4 }],
    };
  }, [reduce]);
  return (
    <Animated.View style={[styles.layer, style]}>{children}</Animated.View>
  );
}

function RoundButton({
  label,
  disabled,
  onPress,
  className,
  reduce,
  hitSlop = 6,
  children,
}: {
  label: string;
  disabled?: boolean;
  onPress?: () => void;
  className: string;
  reduce: boolean;
  /** Room around the 36pt circle. Drop it when a neighbour would overlap. */
  hitSlop?: number;
  children: ReactNode;
}) {
  const scale = useSharedValue(1);
  const style = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={hitSlop}
      onPress={onPress}
      onPressIn={() => {
        if (!reduce) scale.value = withSpring(0.9, SPRING_PRESS);
      }}
      onPressOut={() => {
        scale.value = withSpring(1, SPRING_PRESS);
      }}
    >
      <Animated.View style={[styles.round, style]} className={className}>
        {children}
      </Animated.View>
    </Pressable>
  );
}

function AttachmentChip({
  attachment,
  reduce,
  onRemove,
  onPress,
}: {
  attachment: PromptAttachment;
  reduce: boolean;
  onRemove?: (id: string) => void;
  onPress?: (id: string) => void;
}) {
  const { color: muted } = useResolveClassNames("text-muted");
  const body = (
    <>
      {attachment.icon
        ? renderIcon(attachment.icon, { size: 16, color: muted })
        : null}
      <Text
        numberOfLines={1}
        className="max-w-40 text-[13px] text-foreground"
      >
        {attachment.label}
      </Text>
    </>
  );
  return (
    <RiseIn reduce={reduce}>
      <View
        className="min-h-9 flex-row items-center gap-2 rounded-xl bg-surface py-1 pl-2.5 pr-1.5"
        style={styles.chip}
      >
        {onPress ? (
          // A picked image is worth checking before it goes out: the chip opens it.
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`查看 ${attachment.label}`}
            onPress={() => onPress(attachment.id)}
            className="min-w-0 flex-row items-center gap-2 active:opacity-70"
          >
            {body}
          </Pressable>
        ) : body}
        {onRemove ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Remove ${attachment.label}`}
            hitSlop={8}
            onPress={() => onRemove(attachment.id)}
            className="size-6 items-center justify-center rounded-full active:bg-surface"
          >
            <CrossGlyph size={12} color={muted} />
          </Pressable>
        ) : null}
      </View>
    </RiseIn>
  );
}

export type PromptInputProps = Omit<
  TextInputProps,
  "value" | "defaultValue" | "onChangeText" | "onSubmitEditing" | "children"
> & {
  value?: string;
  /** Defaults to "". */
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  /** Models to choose from, listed in the + menu. */
  models?: PromptModel[];
  model?: string;
  /** Defaults to the first model. */
  defaultModel?: string;
  onModelChange?: (model: string) => void;
  /** Opens the host's model picker from the button left of the send arrow. */
  onOpenModel?: () => void;
  /** Current model's label, used for that button's accessibility text. */
  modelName?: string;
  /** Things to add to the prompt, listed in the + menu. */
  actions?: PromptAction[];
  onAction?: (action: string) => void;
  /** Files and images added to the prompt, shown as chips above the text. */
  attachments?: PromptAttachment[];
  onRemoveAttachment?: (id: string) => void;
  /** Tapping an attachment opens it (an image preview before sending). */
  onPressAttachment?: (id: string) => void;
  /** Shows a mic while the field is empty, such as to start dictation or voice mode. */
  onVoice?: () => void;
  /** Called with the trimmed prompt and the selected model. Clears the field when uncontrolled. */
  onSubmit?: (value: string, model?: string) => void | Promise<void>;
  /**
   * While true, the trailing send button becomes a stop button. With text in
   * the field it also shows a queue button, so the prompt can wait its turn.
   */
  loading?: boolean;
  onStop?: () => void;
  /** Puts the last prompt back in an empty field when you stop a reply. Defaults to true. */
  restoreOnStop?: boolean;
  /** Lines the field grows to before scrolling. Defaults to 6. */
  maxRows?: number;
  /** Keep controls beside the text as it grows, preserving the capsule outline. */
  layout?: "adaptive" | "capsule";
  /** Extra controls beside the + button once the composer opens up. */
  leadingAction?: ReactNode;
  /** Decorative surface rendered behind the input and controls. */
  backdrop?: ReactNode;
  disabled?: boolean;
  /** Classes for the composer surface. */
  className?: string;
  disableAnimation?: boolean;
  ref?: Ref<TextInputInstance>;
};

/**
 * A chat composer in the style of ChatGPT: a soft pill with a + menu, the
 * field, and a mic that turns into a send arrow as you type. When the text
 * wraps, the pill opens into a card with the buttons in a row underneath.
 * Attachments ride above the text as removable chips. While a reply is
 * streaming and the field has text, a second arrow queues the prompt behind it
 * instead of stopping the turn.
 */
export function PromptInput({
  value: controlledValue,
  defaultValue = "",
  onValueChange,
  models = [],
  model: controlledModel,
  defaultModel,
  onModelChange,
  onOpenModel,
  modelName,
  actions = [],
  onAction,
  attachments = [],
  onRemoveAttachment,
  onPressAttachment,
  onVoice,
  onSubmit,
  loading = false,
  onStop,
  restoreOnStop = true,
  maxRows = 6,
  layout = "adaptive",
  leadingAction,
  backdrop,
  disabled = false,
  className = "",
  disableAnimation = false,
  placeholder = "Ask anything",
  accessibilityLabel,
  ref,
  ...inputProps
}: PromptInputProps) {
  const reducedMotion = useReducedMotionPreference();
  const reduce = reducedMotion || disableAnimation;
  const [internalValue, setInternalValue] = useState(defaultValue);
  const value = controlledValue ?? internalValue;
  const [internalModel, setInternalModel] = useState(
    defaultModel ?? models[0]?.value,
  );
  const model = controlledModel ?? internalModel;
  const [width, setWidth] = useState(0);
  // Wrapped heights of the text at the pill's field width and at full width,
  // measured off-screen so the layout never feeds back into its own choice.
  const [inlineHeight, setInlineHeight] = useState(LINE_HEIGHT);
  const [wideHeight, setWideHeight] = useState(LINE_HEIGHT);
  const [menuOpen, setMenuOpen] = useState(false);
  const surfaceRef = useRef<ViewInstance>(null);
  const lastPrompt = useRef("");
  const turn = useSharedValue(0);
  const plusScale = useSharedValue(1);
  const { color: onPrimary } = useResolveClassNames("text-on-primary");
  const { color: foreground } = useResolveClassNames("text-foreground");
  const { color: muted } = useResolveClassNames("text-muted");
  const { color: primary } = useResolveClassNames("text-primary");
  // 选中底色要半透明：用前景色会把选中段涂成一块不透明黑条（见 components/input）。
  const selectionColor = rgba(typeof primary === "string" ? primary : "#4f7cff", 0.3);

  const trimmed = value.trim();
  const hasContent = trimmed.length > 0 || attachments.length > 0;
  const canSubmit = hasContent && !disabled && !loading;
  // While a turn runs the field stays usable: the stop button keeps its place
  // and a second button queues this prompt behind the running turn.
  const canQueue = hasContent && !disabled && loading && Boolean(onSubmit);
  const hasMenu = actions.length > 0 || models.length > 0;
  // One line sits in the pill; a second line opens it into a card. Attachments
  // always need the card: chips stacked inside the pill pushed the field out.
  const multiline = inlineHeight > LINE_HEIGHT * 1.5;
  const expanded = promptExpanded(layout, multiline, attachments.length);
  const contentHeight = expanded ? wideHeight : inlineHeight;
  // One line keeps the fixed 22pt line box; wrapped text drops it and grows by
  // the measured height until `maxRows`, then scrolls (see prompt-layout.ts).
  const metrics = promptFieldLayout(contentHeight, maxRows);
  // The placeholder is drawn by the component, not by the native hint: an
  // Android hint lays itself out with the raw font metrics, so it ignores the
  // 22pt line box and sits above the caret. This one shares the field's box.
  const showPlaceholder = value.length === 0 && placeholder.length > 0;
  const inner = Math.max(0, width - SURFACE_PADDING * 2);
  // The trailing cluster is one button while idle and two while a turn runs and
  // the field holds something to queue; the mirror must measure the field at
  // the width it really gets, or the wrapped text would be misjudged.
  const trailingWidth = BUTTON + (canQueue ? BUTTON + ROW_GAP : 0) + (onOpenModel ? BUTTON + ROW_GAP : 0);
  // plus ↔ field ↔ 模型 ↔ 排队 ↔ 发送，每多一个按钮多一个间距。
  const gaps = ROW_GAP * (2 + (onOpenModel ? 1 : 0) + (canQueue ? 1 : 0));
  const inlineWidth =
    inner - (hasMenu ? BUTTON : 0) - trailingWidth - gaps - INLINE_INSET * 2;
  const wideWidth = inner - WIDE_INSET * 2;
  // A zero-width space keeps a trailing newline's line in the measurement.
  const mirror = `${value}\u200b`;
  const selectedModel = models.find((entry) => entry.value === model);

  useEffect(() => {
    turn.value = reduce
      ? menuOpen
        ? 1
        : 0
      : withSpring(menuOpen ? 1 : 0, SPRING_SWAP);
  }, [menuOpen, reduce, turn]);
  const plusPressStyle = useAnimatedStyle(() => ({
    transform: [{ scale: plusScale.value }],
  }));
  const plusStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${turn.value * 45}deg` }],
  }));

  const setValue = (next: string) => {
    if (controlledValue === undefined) setInternalValue(next);
    onValueChange?.(next);
  };

  const submit = () => {
    if (!canSubmit && !canQueue) return;
    // A queued prompt already sits in the host queue, so stopping the turn must
    // not also drop a second copy back into the empty field.
    lastPrompt.current = canQueue ? "" : trimmed;
    void onSubmit?.(trimmed, model);
    if (controlledValue === undefined) setInternalValue("");
  };

  const stop = () => {
    onStop?.();
    if (restoreOnStop && value.trim() === "" && lastPrompt.current)
      setValue(lastPrompt.current);
  };

  // The trailing button: stop while loading, send once there's something to
  // send, otherwise the mic when there's a voice handler.
  const trailing: "stop" | "send" | "voice" = loading
    ? "stop"
    : canSubmit || !onVoice
      ? "send"
      : "voice";
  const trailingIcons = usePresence(trailing, trailing, () =>
    reduce ? 0 : 240,
  );
  const filled = trailing === "stop" || (trailing === "send" && canSubmit);

  const plus = hasMenu ? (
    <Animated.View layout={reduce ? undefined : GLIDE}>
      <Menu
        open={menuOpen}
        onOpenChange={setMenuOpen}
        disableAnimation={disableAnimation}
        anchorRef={surfaceRef}
      >
        <MenuTrigger
          accessibilityLabel={
            selectedModel
              ? `Add to prompt, model ${selectedModel.label}`
              : "Add to prompt"
          }
          disabled={disabled}
          onPressIn={() => {
            if (!reduce) plusScale.value = withSpring(0.9, SPRING_PRESS);
          }}
          onPressOut={() => {
            plusScale.value = withSpring(1, SPRING_PRESS);
          }}
        >
          <Animated.View
            style={[styles.round, plusPressStyle]}
            className={menuOpen ? "bg-foreground/10" : ""}
          >
            <Animated.View style={plusStyle}>
              <PlusGlyph size={20} color={foreground} strokeWidth={1.8} />
            </Animated.View>
          </Animated.View>
        </MenuTrigger>
        <MenuContent align="start">
          {actions.map((action) => (
            <MenuItem
              key={action.value}
              icon={action.icon}
              description={action.description}
              disabled={action.disabled}
              onSelect={() => onAction?.(action.value)}
            >
              {action.label}
            </MenuItem>
          ))}
          {actions.length > 0 && models.length > 0 ? <MenuSeparator /> : null}
          {models.length > 0 ? (
            <>
              <MenuLabel>Model</MenuLabel>
              <MenuRadioGroup
                value={model}
                onValueChange={(next) => {
                  if (controlledModel === undefined) setInternalModel(next);
                  onModelChange?.(next);
                }}
              >
                {models.map((entry) => (
                  <MenuRadioItem
                    key={entry.value}
                    value={entry.value}
                    icon={entry.icon}
                    description={entry.description}
                    disabled={entry.disabled}
                  >
                    {entry.label}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </>
          ) : null}
        </MenuContent>
      </Menu>
    </Animated.View>
  ) : null;

  // 模型按钮：输入框右侧、发送键左边，向上弹出宿主提供的模型列表。
  const modelButton = onOpenModel ? (
    <Animated.View layout={reduce ? undefined : GLIDE}>
      <RoundButton
        label={modelName ? "切换模型，当前 " + modelName : "切换模型"}
        onPress={onOpenModel}
        className=""
        reduce={reduce}
        hitSlop={0}
      >
        <ModelIcon size={19} color={foreground} />
      </RoundButton>
    </Animated.View>
  ) : null;

  const send = (
    <Animated.View layout={reduce ? undefined : GLIDE}>      <RoundButton
        label={
          trailing === "stop"
            ? "Stop generating"
            : trailing === "voice"
              ? "Voice"
              : "Send prompt"
        }
        disabled={
          trailing === "stop"
            ? !onStop
            : trailing === "send"
              ? !canSubmit
              : disabled
        }
        reduce={reduce}
        onPress={
          trailing === "stop" ? stop : trailing === "voice" ? onVoice : submit
        }
        // Two 36pt circles sit side by side while a turn runs: keep each hit
        // area inside its own circle so queueing can never stop the turn.
        hitSlop={canQueue ? 0 : 6}
        className={
          filled ? "bg-primary/20" : trailing === "voice" ? "" : "bg-foreground/10"
        }
      >
        {trailingIcons.map((item) => (
          <SwapIcon
            key={item.key}
            appear={item.appear}
            exiting={item.exiting}
            reduce={reduce}
          >
            {item.value === "stop" ? (
              <StopGlyph size={12} color={primary} />
            ) : item.value === "voice" ? (
              <VoiceIcon size={24} color={foreground} />
            ) : (
              <ArrowUpGlyph
                size={18}
                color={canSubmit ? primary : muted}
                strokeWidth={2.25}
              />
            )}
          </SwapIcon>
        ))}
      </RoundButton>
    </Animated.View>
  );

  /**
   * The second trailing action while a turn is running. It is quieter than the
   * stop button (which keeps the primary fill and the right-hand corner) and
   * only appears once there is something to queue.
   */
  const queue = canQueue ? (
    <Animated.View layout={reduce ? undefined : GLIDE}>
      <RoundButton
        label="排队发送"
        reduce={reduce}
        onPress={submit}
        hitSlop={0}
        className="bg-primary/15"
      >
        <ArrowUpGlyph size={18} color={primary} strokeWidth={2.25} />
      </RoundButton>
    </Animated.View>
  ) : null;

  const field = (
    <TextInput
      ref={ref}
      multiline
      value={value}
      onChangeText={setValue}
      editable={!disabled}
      accessibilityLabel={accessibilityLabel ?? placeholder}
      scrollEnabled={metrics.scrollEnabled}
      cursorColor={foreground}
      selectionColor={selectionColor}
      className="text-[16px] text-foreground"
      style={[
        styles.field,
        { height: metrics.singleLine ? BUTTON : metrics.height + FIELD_PADDING * 2 },
        expanded ? styles.fieldWide : styles.fieldInline,
        metrics.singleLine ? styles.fieldSingle : styles.fieldMulti,
      ]}
      {...inputProps}
    />
  );

  return (
    <View ref={surfaceRef} collapsable={false}>
      <Animated.View
        layout={reduce || layout === "capsule" ? undefined : GLIDE}
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
        style={[styles.surface, expanded ? styles.card : styles.pill]}
        className={`${backdrop ? "" : "bg-surface"} ${disabled ? "opacity-60" : ""} ${className}`}
      >
      {backdrop}
      {attachments.length > 0 ? (
        <View style={styles.attachments}>
          {attachments.map((attachment) => (
            <AttachmentChip
              key={attachment.id}
              attachment={attachment}
              reduce={reduce}
              onRemove={onRemoveAttachment}
              onPress={onPressAttachment}
            />
          ))}
        </View>
      ) : null}
      {/* The field keeps one place in the tree, so it never loses focus as the shape changes. */}
      <View style={expanded ? undefined : styles.row}>
        {expanded ? null : plus}
      <View style={expanded ? styles.fieldRowWide : styles.fieldRowInline}>
        {field}
        {showPlaceholder ? (
          <View
            pointerEvents="none"
            style={[styles.placeholder, expanded ? styles.placeholderWide : styles.placeholderInline]}
            importantForAccessibility="no-hide-descendants"
          >
            <Text numberOfLines={1} className="text-[16px] text-muted" style={styles.placeholderText}>
              {placeholder}
            </Text>
          </View>
        ) : null}
      </View>
        {expanded ? null : modelButton}
        {expanded ? null : queue}
        {expanded ? null : send}
      </View>
      {expanded ? (
        <Animated.View
          entering={reduce ? undefined : FadeIn.duration(160)}
          style={styles.toolbar}
        >
          {plus}
          {leadingAction}
          <View style={styles.spacer} />
          {modelButton}
          {queue}
          {send}
        </Animated.View>
      ) : null}
      {width > 0 ? (
        <View
          pointerEvents="none"
          style={styles.mirrors}
          importantForAccessibility="no-hide-descendants"
        >
          <Text
            className="text-[16px]"
            style={[styles.mirror, { width: inlineWidth }]}
            onLayout={({ nativeEvent }) =>
              setInlineHeight(nativeEvent.layout.height)
            }
          >
            {mirror}
          </Text>
          <Text
            className="text-[16px]"
            style={[styles.mirror, { width: wideWidth }]}
            onLayout={({ nativeEvent }) =>
              setWideHeight(nativeEvent.layout.height)
            }
          >
            {mirror}
          </Text>
        </View>
      ) : null}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  surface: { overflow: "hidden", padding: SURFACE_PADDING, justifyContent: "center" },
  // The pill's floor is the field's single-line height plus the surface padding
  // (36 + 6 + 6), so the caret and the placeholder sit on the pill's centre.
  pill: { borderRadius: 28, minHeight: BUTTON + SURFACE_PADDING * 2 },
  card: { borderRadius: 24 },
  row: { flexDirection: "row", alignItems: "flex-end", gap: ROW_GAP, width: "100%" },
  // The field's slot: one line is a 36pt box that centres the 22pt line box, so
  // the caret, the text and the placeholder share one optical centre.
  fieldBox: { justifyContent: "center" },
  fieldBoxInline: { flex: 1 },
  fieldBoxWide: {},
  // 输入框的槽：field 与自绘 placeholder 都在这里，占满同一块宽度。
  fieldRowInline: { flex: 1, flexDirection: "row" },
  fieldRowWide: { width: "100%", flexDirection: "row" },
  field: { flex: 1, flexBasis: 0, minWidth: 0, fontSize: FONT_SIZE },
  // One line: the input is exactly one 22pt line box (no vertical padding — the
  // wrapper owns the centring), and Android's font padding is off.
  fieldSingle: {
    paddingTop: FIELD_PADDING,
    paddingBottom: FIELD_PADDING,
    lineHeight: LINE_HEIGHT,
    includeFontPadding: false,
    textAlignVertical: "center",
  },
  // Wrapped text: no explicit lineHeight (a fixed one clips/biases the first
  // line of a scrolling multiline input on Android) and top-aligned so the
  // caret and the first line stay visible while the field scrolls.
  fieldMulti: { paddingTop: FIELD_PADDING, paddingBottom: FIELD_PADDING, textAlignVertical: "top" },
  fieldInline: { paddingHorizontal: INLINE_INSET },
  fieldWide: { paddingHorizontal: WIDE_INSET },
  // Drawn by the component so it never inherits the platform's hint baseline.
  placeholder: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0, justifyContent: "center" },
  placeholderInline: { paddingHorizontal: INLINE_INSET },
  placeholderWide: { paddingHorizontal: WIDE_INSET },
  placeholderText: { fontSize: FONT_SIZE, lineHeight: LINE_HEIGHT, includeFontPadding: false },
  mirrors: { position: "absolute", left: 0, top: 0, opacity: 0 },
  // Measured without a lineHeight so the height matches the multiline field.
  mirror: { position: "absolute", left: 0, top: 0, fontSize: FONT_SIZE },
  toolbar: { flexDirection: "row", alignItems: "center", gap: ROW_GAP, marginTop: 2 },
  spacer: { flex: 1 },
  attachments: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    padding: 4,
    paddingBottom: 2,
  },
  chip: {
    shadowColor: "#000",
    shadowOpacity: 0.05,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  round: {
    width: BUTTON,
    height: BUTTON,
    borderRadius: BUTTON / 2,
    alignItems: "center",
    justifyContent: "center",
  },
  layer: { position: "absolute" },
});
