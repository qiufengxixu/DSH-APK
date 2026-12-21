/**
 * The two 「显示…」 switches in the chat's ⋯ menu, remembered across launches.
 *
 * They used to be plain component state, so every reinstall (or app restart)
 * silently turned the process rows off again — which reads as 「思考过程没了」.
 * Process details default to ON: the desktop shows the run summary out of the
 * box, and a phone that hides it looks broken.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'dshremote_view_v1';

export type ViewPrefs = {
  /** 显示思考与工具细节（过程行、思考步骤、工具调用）。 */
  showProcess: boolean;
  /** 显示回合分隔线。 */
  showTurns: boolean;
};

export const DEFAULT_VIEW_PREFS: ViewPrefs = { showProcess: true, showTurns: false };

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** Read both switches; a missing or corrupt record yields the defaults. */
export async function loadViewPrefs(): Promise<ViewPrefs> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (!raw) return DEFAULT_VIEW_PREFS;
    const parsed = JSON.parse(raw) as Partial<ViewPrefs> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_VIEW_PREFS;
    return {
      showProcess: flag(parsed.showProcess, DEFAULT_VIEW_PREFS.showProcess),
      showTurns: flag(parsed.showTurns, DEFAULT_VIEW_PREFS.showTurns),
    };
  } catch {
    return DEFAULT_VIEW_PREFS;
  }
}

/** Persist both switches; failures are silent (the UI keeps its state). */
export async function saveViewPrefs(prefs: ViewPrefs): Promise<void> {
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    // Nothing to do: the switch still works for this launch.
  }
}
