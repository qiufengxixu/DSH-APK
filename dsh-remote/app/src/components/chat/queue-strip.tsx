import { useState } from 'react';
import {Modal, Pressable, TextInput, View, StyleSheet } from 'react-native';
import { Text } from '../../primitives/text';
import { useResolveClassNames } from 'uniwind';

import {
  QUEUE_COLLAPSED_ROWS,
  QUEUE_INSERTED_LABEL,
  QUEUE_STEERED_LABEL,
  queueExpandLabel,
  queueHeaderLabel,
  queueItemInserted,
  queueItemLabel,
  queueItemSteered,
  visibleQueueItems,
} from '../../lib/queue';
import { useRemoteStore } from '../../lib/store';
import type { QueueItem } from '../../lib/types';
import { CrossGlyph } from '../../primitives/agent-icons';
import { WallpaperPlate } from "../common/wallpaper-plate";

/** The two things a queued row can do: pull it into this step, or drop it. */
type QueueAction = 'steer' | 'remove';

/**
 * The queued-message strip above the status line: one quiet row per message
 * waiting for the running or next turn. Tapping a row (or 「提前」) steers it
 * into the step that is running right now; 「✕」 drops it. The strip renders
 * nothing while the queue is empty, so the composer never reserves space it
 * does not need.
 */
export function QueueStrip() {
  const queue = useRemoteStore((state) => state.current.queue);
  const inserted = useRemoteStore((state) => state.current.queueInserted);
  const actions = useRemoteStore((state) => state.actions);
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState<Record<string, QueueAction>>({});
  // The row being rewritten, plus what is typed so far.
  const [editing, setEditing] = useState<{ item: QueueItem; text: string } | undefined>(undefined);
  const [saving, setSaving] = useState(false);

  const save = () => {
    if (editing === undefined || saving) return;
    const text = editing.text.trim();
    if (text.length === 0) return;
    setSaving(true);
    void actions
      .editQueued(editing.item.itemId, text)
      .then((ok) => {
        if (ok) setEditing(undefined);
      })
      .finally(() => setSaving(false));
  };

  if (queue.length === 0) return null;

  const run = (itemId: string, action: QueueAction) => {
    if (pending[itemId]) return;
    setPending((current) => ({ ...current, [itemId]: action }));
    const request = action === 'steer' ? actions.steerQueued(itemId) : actions.removeQueued(itemId);
    void request.finally(() => {
      setPending((current) => {
        if (current[itemId] !== action) return current;
        const next = { ...current };
        delete next[itemId];
        return next;
      });
    });
  };

  const rows = visibleQueueItems(queue, expanded);
  const collapsible = queue.length > QUEUE_COLLAPSED_ROWS;

  return (
    <View className="shrink-0 px-2 pb-1">
      <View className="min-h-7 flex-row items-center justify-between pl-2">
        <Text numberOfLines={1} className="text-[11px] leading-4 text-muted">
          {queueHeaderLabel(queue.length)}
        </Text>
        {collapsible ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={queueExpandLabel(queue.length, expanded)}
            accessibilityState={{ expanded }}
            hitSlop={4}
            onPress={() => setExpanded((value) => !value)}
            className="min-h-7 justify-center rounded-full px-2 active:bg-surface"
          >
            <Text className="text-[11px] leading-4 text-primary">
              {queueExpandLabel(queue.length, expanded)}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {rows.map((item) => (
        <QueueRow
          key={item.itemId}
          item={item}
          inserted={queueItemInserted(item, inserted)}
          busy={pending[item.itemId]}
          onSteer={() => run(item.itemId, 'steer')}
          onRemove={() => run(item.itemId, 'remove')}
          onEdit={() => setEditing({ item, text: item.text ?? '' })}
        />
      ))}
      <Modal
        visible={editing !== undefined}
        transparent
        animationType="fade"
        onRequestClose={() => setEditing(undefined)}
      >
        <View className="flex-1 items-center justify-center bg-black/50 px-6">
          <View className="w-full overflow-hidden rounded-2xl border border-border p-4">
            <WallpaperPlate pointerEvents="none" style={StyleSheet.absoluteFill} />
            <Text className="text-sm font-medium text-foreground">修改这条排队消息</Text>
            <Text className="mt-1 text-[11px] leading-4 text-muted">
              {(editing?.item.images ?? 0) > 0
                ? '这条消息带图片，改完只保留文字，图片会被去掉。'
                : '改完点保存，内容会替换掉排队里的那条。'}
            </Text>
            <TextInput
              multiline
              autoFocus
              value={editing?.text ?? ''}
              onChangeText={(text) => setEditing((current) => (current ? { ...current, text } : current))}
              placeholder="要改成什么"
              placeholderTextColor="rgba(128,128,128,0.8)"
              className="mt-3 min-h-[96px] rounded-xl border border-border bg-background px-3 py-2 text-[15px] text-foreground"
            />
            <View className="mt-3 flex-row justify-end gap-2">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="取消修改"
                disabled={saving}
                onPress={() => setEditing(undefined)}
                className="min-h-9 justify-center rounded-full px-3 active:opacity-60"
              >
                <Text className="text-sm text-muted">取消</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="保存修改"
                disabled={saving || (editing?.text.trim().length ?? 0) === 0}
                onPress={save}
                className="min-h-9 justify-center rounded-full bg-primary/20 px-4 active:opacity-70"
              >
                <Text className="text-sm font-medium text-primary">{saving ? '保存中…' : '保存'}</Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

/**
 * One queued message: a single-line preview with its actions. The row body
 * steers (the same as 「提前」); the row itself stays out of the accessibility
 * tree so the buttons inside it keep their own focus targets. A row the host has
 * already bound to the next step drops both affordances for steering and says
 * 「待插入」 instead, so a successful steer is visible in the strip itself.
 *
 * Once the message is actually in the transcript the row says 「已插入」 and
 * loses every action: there is nothing left to steer, rewrite or take back — the
 * host simply has not dropped it from the inbox yet (usually a few seconds).
 */
function QueueRow({
  item,
  inserted,
  busy,
  onSteer,
  onRemove,
  onEdit,
}: {
  item: QueueItem;
  inserted: boolean;
  busy?: QueueAction;
  onSteer: () => void;
  onRemove: () => void;
  onEdit: () => void;
}) {
  const { color: muted } = useResolveClassNames('text-muted');
  const label = queueItemLabel(item);
  const steered = queueItemSteered(item);
  const disabled = busy !== undefined;

  return (
    <Pressable
      accessible={false}
      disabled={disabled || inserted}
      onPress={onEdit}
      className={
        'min-h-7 flex-row items-center gap-1 rounded-lg pl-2 pr-0.5 ' +
        (inserted ? 'opacity-75' : disabled || steered ? 'opacity-60' : 'active:bg-surface')
      }
    >
      <Text numberOfLines={1} ellipsizeMode="tail" className="flex-1 text-[12px] leading-4 text-foreground">
        {label}
      </Text>
      {inserted ? (
        <Text className="px-2 text-[11px] leading-4 text-primary">{QUEUE_INSERTED_LABEL}</Text>
      ) : (
        <>
          {steered ? (
            <Text className="px-2 text-[11px] leading-4 text-muted">{QUEUE_STEERED_LABEL}</Text>
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={'提前发送：' + label}
              accessibilityState={{ disabled }}
              hitSlop={6}
              disabled={disabled}
              onPress={onSteer}
              className="min-h-7 justify-center rounded-full px-2 active:bg-surface"
            >
              <Text className="text-[11px] leading-4 text-primary">提前</Text>
            </Pressable>
          )}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={'撤下：' + label}
            accessibilityState={{ disabled }}
            hitSlop={6}
            disabled={disabled}
            onPress={onRemove}
            className="size-7 items-center justify-center rounded-full active:bg-surface"
          >
            <CrossGlyph size={12} color={muted} />
          </Pressable>
        </>
      )}
    </Pressable>
  );
}
