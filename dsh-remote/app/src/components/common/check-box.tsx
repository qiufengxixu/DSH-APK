/**
 * check-box.tsx - 勾选框（20pt 方框，勾上**不是纯色块**：primary 描边 + 15% 染色 + primary 勾）。
 *
 * 用户 2026-12-10：「不是说不允许纯色的东西了吗，为什么离线档案的自动删除无效会话的
 * 勾选和清理离线档案页面的勾选都是纯色的」—— 壁纸开着时，一个 20pt 的实心 primary 方块
 * 就是一块纯色贴纸。所以勾上 = `border-primary` + `bg-primary/15` + primary 勾；
 * 半选 = 同样的框 + 一条 primary 横杠。空着 = `border-border-strong`。
 *
 * 菜单里的 `MenuCheckRow` 和「清理离线档案」列表用的是同一个方框 —— 尺寸、颜色、圆角
 * 必须一样，所以放在这里（原来嵌在 menu.tsx 里，0.4.76；0.4.77 改成描边）。
 */

import { View } from 'react-native';
import { useResolveClassNames } from 'uniwind';

import { CheckGlyph } from '../../primitives/agent-icons';

export function CheckBox({ on, mixed = false }: { on: boolean; mixed?: boolean }) {
  const { color: primary } = useResolveClassNames('text-primary');
  const marked = on || mixed;
  return (
    <View
      className={
        'size-5 items-center justify-center rounded-md border-2 ' +
        (marked ? 'border-primary bg-primary/15' : 'border-border-strong')
      }
    >
      {on ? <CheckGlyph size={12} color={primary} strokeWidth={2.5} /> : null}
      {!on && mixed ? (
        <View
          style={{
            height: 2,
            width: 10,
            borderRadius: 1,
            backgroundColor: typeof primary === 'string' ? primary : undefined,
          }}
        />
      ) : null}
    </View>
  );
}
