/**
 * use-archive.ts - 读一份已下载的离线档案，供会话页做「档案回放」。
 *
 * 刻意不经过 store：离线时 store 的 `current` 是空的（没有会话、没有事件流），
 * 回放只是「把文件里的行交给 buildTranscript」，与连接状态完全解耦。
 * 所以这个 hook 只在 `enabled`（断网 / 连不上宿主）为真时才去读盘。
 */

import { useEffect, useState } from 'react';

import { readArchive } from './archives';
import type { ArchiveEntry } from './archive-format';
import type { SessionEvent } from './types';

export type ArchiveReadState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; entry: ArchiveEntry; events: SessionEvent[] }
  | { status: 'none' };

/** 结果带上「是哪一次请求的」，换会话时旧结果不能覆盖新会话。 */
interface Settled {
  key: string;
  state: ArchiveReadState;
}

/**
 * 读 `<sessionId>` 的档案。
 *
 * `enabled=false` 时什么都不做（在线走实时分支）；从在线切到离线会重新读一次，
 * 这样「刚才还在聊天、电脑突然关机」也能立刻切到档案回放。
 *
 * `stamp` 是索引里的 `updatedAt`（可选）：档案被追加后变了，就重新读一遍，
 * 免得「在线追更过、再断网」时还显示断网前那一次读到的旧内容。
 */
export function useArchive(
  sessionId: string | undefined,
  enabled: boolean,
  stamp?: number,
): { state: ArchiveReadState; reload: () => void } {
  const [generation, setGeneration] = useState(0);
  const [settled, setSettled] = useState<Settled | null>(null);
  // 请求标识：会话变了、手动 reload()、或者档案更新过，都会得到一个新的 key。
  const key = enabled && sessionId ? sessionId + '#' + generation + '#' + (stamp ?? 0) : '';

  useEffect(() => {
    if (!key || !sessionId) return;
    let alive = true;
    void readArchive(sessionId)
      .then((loaded) => {
        if (!alive) return;
        setSettled({
          key,
          state:
            loaded === null
              ? { status: 'none' }
              : { status: 'ready', entry: loaded.entry, events: loaded.events },
        });
      })
      .catch(() => {
        if (!alive) return;
        setSettled({ key, state: { status: 'none' } });
      });
    return () => {
      alive = false;
    };
  }, [key, sessionId]);

  // 没有请求（在线）、或者还没落定 -> 由 key 推导状态，而不是在 effect 里 setState
  // （同步 setState 会多触发一轮渲染，lint 也会拦）。
  if (!key) return { state: { status: 'idle' }, reload: () => setGeneration((value) => value + 1) };
  const state: ArchiveReadState = settled !== null && settled.key === key ? settled.state : { status: 'loading' };
  return { state, reload: () => setGeneration((value) => value + 1) };
}
