/**
 * App-wide replacement for React Native's native `Alert`.
 *
 * The native alert is a system window with a solid white surface, so it ignores
 * the wallpaper. Every caller keeps the same `Alert.alert(title, message,
 * buttons, options)` API; `AlertHost` draws the queue with `WallpaperPlate`.
 */

export type AlertButtonStyle = 'default' | 'cancel' | 'destructive';

export interface AlertButton {
  text?: string;
  onPress?: () => void;
  style?: AlertButtonStyle;
}

export interface AlertOptions {
  /** Defaults to true for the in-app sheet; false keeps it modal. */
  cancelable?: boolean;
  onDismiss?: () => void;
}

export interface AlertEntry {
  id: number;
  title?: string;
  message?: string;
  buttons: AlertButton[];
  options?: AlertOptions;
}

let nextId = 1;
let current: AlertEntry | undefined;
const queue: AlertEntry[] = [];
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function normalizeButtons(buttons?: AlertButton[]): AlertButton[] {
  if (!Array.isArray(buttons) || buttons.length === 0) return [{ text: '好', style: 'default' }];
  return buttons.map((button) => ({ ...button, text: button.text ?? '好' }));
}

export function subscribeAlert(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getCurrentAlert(): AlertEntry | undefined {
  return current;
}

export function dismissAlert(id: number, pressed?: AlertButton): void {
  const entry = current;
  if (entry === undefined || entry.id !== id) return;
  current = queue.shift();
  emit();
  if (pressed?.onPress === undefined && entry.options?.onDismiss === undefined) return;
  // Let the sheet leave the screen before running the caller's continuation.
  setTimeout(() => {
    try {
      pressed?.onPress?.();
    } catch {
      // A callback must never take down the alert queue.
    }
    try {
      entry.options?.onDismiss?.();
    } catch {
      // Same: the dialog is already gone.
    }
  }, 0);
}

export const Alert = {
  alert(title?: string, message?: string, buttons?: AlertButton[], options?: AlertOptions): void {
    const entry: AlertEntry = {
      id: nextId++,
      ...(title === undefined ? {} : { title }),
      ...(message === undefined ? {} : { message }),
      buttons: normalizeButtons(buttons),
      ...(options === undefined ? {} : { options }),
    };
    if (current === undefined) {
      current = entry;
      emit();
    } else {
      queue.push(entry);
    }
  },
};
