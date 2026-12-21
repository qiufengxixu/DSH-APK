import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

/**
 * 回到前台时加一的计数器（第一次挂载是 0）。
 *
 * 用来在 App 从后台回来时**重建某几行**：安卓上有些原生视图（可选中文字的
 * `MessageSelectionView`、包着它的气泡）在窗口重新 attach 之后会留下坏的尺寸／
 * 绘制状态 —— 文字被裁掉、只剩一个空气泡，而「重进一次会话」就好了（用户
 * 2026-12-10 / 12-13 两次报这个）。重进会话本质上就是把这些行重建了一遍，所以
 * 这里把同样的动作缩小到「受影响的那一行」上。
 *
 * 为什么不用「整页重进」：那会丢滚动位置、重放所有入场动画；这里只重建自己发的
 * 消息行，并且重建时关掉入场动画（见 UserMessageRow 的 disableAnimation）。
 */
export function useForegroundEpoch(): number {
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    let settle: ReturnType<typeof setTimeout> | undefined;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      setEpoch((value) => value + 1);
      // AppState can fire before the activity's window is fully reattached.
      // Rebuild the user rows once more after the resume settles so a native
      // selection view that measured itself during the transition gets a clean
      // layout pass. Only the user rows key off this counter.
      if (settle !== undefined) clearTimeout(settle);
      settle = setTimeout(() => setEpoch((value) => value + 1), 500);
    });
    return () => {
      if (settle !== undefined) clearTimeout(settle);
      subscription.remove();
    };
  }, []);
  return epoch;
}
