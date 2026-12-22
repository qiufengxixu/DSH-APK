/**
 * use-downloads.ts - the in-memory copy of the 「已下载」 history.
 *
 * The persisted list is read once per launch and kept in module state so every
 * save card can answer "is this file already on the phone?" without touching
 * AsyncStorage on each render. Entries whose file disappeared are dropped on
 * read, and a successful save (or a delete in settings) pushes a fresh list in,
 * which flips the cards without a remount.
 *
 * 用户 2026-12-22：多台电脑的「已下载」必须分开。记录按当前 hostKey 读，
 * 切换电脑时先丢掉内存里的旧列表，卡片不会把 A 电脑下载过的同名文件当成 B 的。
 *
 * The state is plain module state (like download-progress.ts) so node --test
 * can exercise it with a substituted storage; `useDownloaded()` is only the
 * thin React binding.
 */

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import { findDownloadRecord, pruneDownloadRecords, type DownloadRecord } from './download-history';
import { downloadFileExists, loadDownloadHistory } from './downloads';
import { getActiveHostKey, subscribeActiveHostKey } from './host-scope';

type Listener = () => void;

/** null until the first refresh finishes. */
let records: readonly DownloadRecord[] | null = null;
/** 这份内存列表属于哪台电脑；和当前电脑不一致时当作没有。 */
let recordsScope: string | undefined;
/**
 * 每台电脑最近一次的「已下载」列表（用户 2026-12-22：切电脑不清内存，
 * 不在线的电脑切回来也要能看上次的列表）。进程重启后从磁盘重读。
 */
const recordsByHost = new Map<string, readonly DownloadRecord[]>();
let loading: Promise<readonly DownloadRecord[]> | null = null;
let loadingScope: string | undefined;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** The list currently in memory (null before the first refresh). */
export function getDownloadedRecords(): readonly DownloadRecord[] | null {
  const scope = getActiveHostKey();
  if (recordsScope === scope) return records;
  return recordsByHost.get(scope) ?? null;
}

export function subscribeDownloaded(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Replace the in-memory list. Settings pushes its pruned copy through this so
 * cards stop offering a file whose record (or file) is gone.
 */
export function setDownloadedRecords(list: readonly DownloadRecord[]): void {
  records = list;
  recordsScope = getActiveHostKey();
  recordsByHost.set(recordsScope, list);
  missingFiles.clear();
  emit();
}

/**
 * Records whose file was already missing when a card asked about it.
 *
 * Checking the disk on every lookup is fine (one stat per visible card), but the
 * answer must not flip a card back and forth while a screen re-renders, and a
 * record must not be *deleted* just because a card mount happened to race an
 * unmounted share. So a miss is remembered until the next read of the persisted
 * list.
 */
const missingFiles = new Set<string>();

/** The record that already covers `key` (a path, URI or file name). */
export function findDownloaded(key: string | null | undefined): DownloadRecord | undefined {
  const list = getDownloadedRecords();
  if (list === null) return undefined;
  const record = findDownloadRecord(list, key);
  if (record === undefined) return undefined;
  if (missingFiles.has(record.id)) return undefined;
  // The file can disappear outside the app (the Files app, a cleaner, a delete
  // on another screen). A card that kept saying 已下载 until the next launch was
  // the bug: verify the file itself, not just the record.
  if (downloadFileExists(record.path)) return record;
  missingFiles.add(record.id);
  return undefined;
}

/** True when `key` is already on the phone. */
export function isDownloaded(key: string | null | undefined): boolean {
  return findDownloaded(key) !== undefined;
}

/**
 * Reads the persisted history into memory, dropping entries whose file is gone
 * (a card must not offer 已下载 for a file the user deleted). The first call is
 * shared by every mounted card; `force` re-reads after a save (the store
 * appended a record) or after a delete. Persisting the pruned list stays the
 * job of the 「已下载」 settings section, so a refresh never rewrites storage.
 * Never rejects.
 */
export function refreshDownloaded(force = false): Promise<readonly DownloadRecord[]> {
  const scope = getActiveHostKey();
  if (!force && records !== null && recordsScope === scope) return Promise.resolve(records);
  if (loading !== null && loadingScope === scope) {
    // A save must never be hidden by a read that started before it wrote, so a
    // forced refresh queues a new read behind the one in flight.
    return force ? loading.then(() => refreshDownloaded(true)) : loading;
  }
  const read = loadDownloadHistory(scope)
    .then((list) => {
      // 读的过程中切了电脑：这份列表已经不属于当前电脑，丢掉重读。
      if (getActiveHostKey() !== scope) {
        if (loading === read) {
          loading = null;
          loadingScope = undefined;
        }
        return refreshDownloaded(true);
      }
      records = pruneDownloadRecords(list, downloadFileExists);
      recordsScope = scope;
      recordsByHost.set(scope, records);
      missingFiles.clear();
      if (loading === read) {
        loading = null;
        loadingScope = undefined;
      }
      emit();
      return records;
    })
    .catch(() => {
      if (loading === read) {
        loading = null;
        loadingScope = undefined;
      }
      if (getActiveHostKey() === scope) {
        records = records ?? [];
        recordsScope = scope;
        emit();
      }
      return getDownloadedRecords() ?? [];
    });
  loading = read;
  loadingScope = scope;
  return read;
}

/** Drops the in-memory copy (disconnect, host switch, tests). */
export function forgetDownloaded(): void {
  const scope = getActiveHostKey();
  recordsByHost.delete(scope);
  if (recordsScope === scope) records = null;
  if (recordsScope === scope) recordsScope = undefined;
  loading = null;
  loadingScope = undefined;
  missingFiles.clear();
  emit();
}

// 切电脑：先把旧电脑的列表留在内存里，再把新电脑上次的列表铺上来。
// 不会清空任何一台的缓存，切回来（哪怕不在线）还能看。
subscribeActiveHostKey(() => {
  const next = getActiveHostKey();
  if (records !== null && recordsScope !== undefined) recordsByHost.set(recordsScope, records);
  records = recordsByHost.get(next) ?? null;
  recordsScope = next;
  loading = null;
  loadingScope = undefined;
  missingFiles.clear();
  emit();
});

/** What a save card needs from the history. */
export interface DownloadedState {
  /** null until the first refresh finishes. */
  records: readonly DownloadRecord[] | null;
  isDownloaded: (key: string | null | undefined) => boolean;
  /** The record covering `key`, so the card can open the saved file. */
  find: (key: string | null | undefined) => DownloadRecord | undefined;
  /** Re-read the persisted list (after a save or a delete). */
  refresh: () => Promise<readonly DownloadRecord[]>;
}

/**
 * Subscribes a component to the 「已下载」 history. The first mount loads it;
 * `refresh()` is what a save calls so the card flips to 已下载 immediately.
 */
export function useDownloaded(): DownloadedState {
  const list = useSyncExternalStore(subscribeDownloaded, getDownloadedRecords, getDownloadedRecords);
  useEffect(() => {
    void refreshDownloaded();
    const offScope = subscribeActiveHostKey(() => {
      void refreshDownloaded(true);
    });
    // A file can be deleted in the Files app (or by a cleaner) while a chat stays
    // mounted. Nothing used to re-read the list on return, so the card kept
    // saying 已下载 until the settings page was opened — push a fresh read here.
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refreshDownloaded(true);
    });
    return () => {
      offScope();
      subscription.remove();
    };
  }, []);
  const find = useCallback((key: string | null | undefined) => findDownloadRecord(list, key), [list]);
  const check = useCallback((key: string | null | undefined) => findDownloadRecord(list, key) !== undefined, [list]);
  const refresh = useCallback(() => refreshDownloaded(true), []);
  return { records: list, isDownloaded: check, find, refresh };
}
