import { type ColorValue, Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from '../../primitives/text';
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useResolveClassNames } from "uniwind";

import { SkeletonBlock, SkeletonGroup } from "../common/skeleton";
import { WallpaperPlate } from "../common/wallpaper-plate";
import { Toggle } from "../appearance/toggle";
import { CheckGlyph, CrossGlyph } from "../../primitives/agent-icons";
import type { ModelChoice, ModelGroup, ModelSelectionLike, ReasoningEffortOption } from "./models";
import { findChoice, selectionKey } from "./models";

export type ModelPickerProps = {
  visible: boolean;
  groups: readonly ModelGroup[];
  selected: ModelSelectionLike | undefined;
  loading?: boolean;
  error?: string;
  /** 启用智能体团队协作：undefined = 宿主未提供，隐藏开关。 */
  teamEnabled?: boolean;
  teamBusy?: boolean;
  /** 选中一个模型（不关闭，留在这里选推理等级）。 */
  onSelect: (selection: ModelSelectionLike) => void;
  /** 选中一个推理等级；undefined = 交给供应商默认。 */
  onSelectReasoning?: (effortId: string | undefined) => void;
  onTeamChange?: (enabled: boolean) => void;
  onClose: () => void;
};

/**
 * A bottom sheet listing the host's model catalog, grouped by provider, plus
 * the model's own 推理等级 menu and the Agent Teams switch — the same three
 * things the desktop shows in its model menu.
 */
export function ModelPicker({
  visible,
  groups,
  selected,
  loading = false,
  error,
  teamEnabled,
  teamBusy = false,
  onSelect,
  onSelectReasoning,
  onTeamChange,
  onClose,
}: ModelPickerProps) {
  const insets = useSafeAreaInsets();
  const { color: primary } = useResolveClassNames("text-primary");
  const { color: muted } = useResolveClassNames("text-muted");
  const currentKey = selectionKey(selected);
  const empty = groups.length === 0;
  const selectedChoice = findChoice(groups, selected);
  const reasoning = selectedChoice?.reasoning;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View className="flex-1 justify-end">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭模型选择"
          onPress={onClose}
          className="absolute inset-0 bg-black/45"
        />
        <View
          className="max-h-[86%] overflow-hidden rounded-t-3xl"
          style={{ paddingBottom: insets.bottom + 8 }}
        >
          {/* A window onto the wallpaper, so the list behind does not read through. */}
          <WallpaperPlate pointerEvents="none" style={StyleSheet.absoluteFill} />
          <View className="mb-1 mt-3 h-1 w-8 self-center rounded-full bg-border-strong" />
          <View className="flex-row items-center px-4 pb-1 pt-3">
            <Text className="flex-1 text-base font-semibold leading-6 text-foreground">
              选择模型
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭"
              onPress={onClose}
              className="size-12 items-center justify-center rounded-full active:bg-surface"
            >
              <CrossGlyph size={16} color={muted} />
            </Pressable>
          </View>
          <View className="mx-4 mb-2 h-px bg-border" />
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="pb-2"
          >
            {loading && empty ? (
              <SkeletonGroup className="gap-6 px-4 py-5">
                {[0, 1, 2].map((id) => <View key={id} className="gap-2"><SkeletonBlock className="h-4 w-1/2" /><SkeletonBlock className="h-3 w-4/5" /></View>)}
              </SkeletonGroup>
            ) : empty ? (
              <View className="px-4 py-8">
                <Text className="text-center text-sm text-muted">
                  {error ?? "宿主没有提供可切换的模型"}
                </Text>
              </View>
            ) : (
              groups.map((group) => (
                <View key={group.id} className="pb-1">
                  <Text className="px-4 py-2 text-[11px] font-medium uppercase tracking-wider text-muted">
                    {group.name}
                  </Text>
                  {group.choices.map((choice) => (
                    <ModelRow
                      key={choice.key}
                      choice={choice}
                      selected={selectionKey(choice) === currentKey}
                      primary={primary}
                      onSelect={() => onSelect(choice)}
                    />
                  ))}
                </View>
              ))
            )}

            {reasoning && onSelectReasoning ? (
              <ReasoningSection
                reasoning={reasoning}
                selected={selected}
                primary={primary}
                onSelect={onSelectReasoning}
              />
            ) : null}

            {teamEnabled !== undefined && onTeamChange ? (
              <TeamRow
                enabled={teamEnabled}
                busy={teamBusy}
                onChange={onTeamChange}
              />
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

function ReasoningSection({
  reasoning,
  selected,
  primary,
  onSelect,
}: {
  reasoning: { efforts: ReasoningEffortOption[]; defaultEffort?: string };
  selected: ModelSelectionLike | undefined;
  primary: ColorValue | undefined;
  onSelect: (effortId: string | undefined) => void;
}) {
  // 供应商没写死默认时，多给一个「默认」；写了默认就只在 efforts 里选。
  const options: { id: string | undefined; name: string; description?: string }[] = [
    ...(reasoning.defaultEffort === undefined
      ? [{ id: undefined as string | undefined, name: '默认' }]
      : []),
    ...reasoning.efforts.map((effort) => ({ id: effort.id, name: effort.name, description: effort.description })),
  ];
  const current = selected?.reasoningEffort;
  const defaultSelected = reasoning.defaultEffort === undefined ? current === undefined : current === reasoning.defaultEffort;
  return (
    <View className="mt-1 pb-1">
      <Text className="px-4 py-2 text-[11px] font-medium uppercase tracking-wider text-muted">
        推理等级
      </Text>
      {options.map((option) => {
        const selected = option.id === undefined ? defaultSelected : current === option.id;
        return (
          <Pressable
            key={option.id ?? 'default'}
            accessibilityRole="radio"
            accessibilityState={{ selected }}
            accessibilityLabel={option.name}
            onPress={() => onSelect(option.id)}
            className="min-h-[44px] flex-row items-center gap-3 px-4 py-2 active:bg-surface"
          >
            <View className="flex-1">
              <Text
                numberOfLines={1}
                className={selected ? 'text-[14px] font-medium text-primary' : 'text-[14px] text-foreground'}
              >
                {option.name}
              </Text>
              {option.description ? (
                <Text numberOfLines={1} className="mt-0.5 text-[12px] text-muted">
                  {option.description}
                </Text>
              ) : null}
            </View>
            {selected ? <CheckGlyph size={16} color={primary} strokeWidth={2.25} /> : null}
          </Pressable>
        );
      })}
    </View>
  );
}

function TeamRow({
  enabled,
  busy,
  onChange,
}: {
  enabled: boolean;
  busy: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <View className="mx-4 mt-2 border-t border-border pt-3">
      <View className="flex-row items-center gap-3">
        <View className="min-w-0 flex-1">
          <Text className="text-[14px] text-foreground">启用智能体团队协作</Text>
          <Text className="mt-0.5 text-[12px] leading-4 text-muted">
            通过共享任务板协调多个智能体，复杂任务更佳，token 开销更高。
          </Text>
        </View>
        <Toggle value={enabled} disabled={busy} label="启用智能体团队协作" onValueChange={onChange} />
      </View>
    </View>
  );
}

function ModelRow({
  choice,
  selected,
  primary,
  onSelect,
}: {
  choice: ModelChoice;
  selected: boolean;
  primary: ColorValue | undefined;
  onSelect: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      accessibilityLabel={choice.label}
      onPress={onSelect}
      className="min-h-[52px] flex-row items-center gap-3 px-4 py-2.5 active:bg-surface"
    >
      <View className="flex-1">
        <Text
          numberOfLines={1}
          className={
            selected
              ? "text-[15px] font-medium text-primary"
              : "text-[15px] font-medium text-foreground"
          }
        >
          {choice.label}
        </Text>
        {choice.description ? (
          <Text numberOfLines={1} className="mt-0.5 text-[12px] text-muted">
            {choice.description}
          </Text>
        ) : null}
      </View>
      {selected ? <CheckGlyph size={18} color={primary} strokeWidth={2.25} /> : null}
    </Pressable>
  );
}
