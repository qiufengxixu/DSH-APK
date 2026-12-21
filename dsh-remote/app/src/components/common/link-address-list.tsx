/**
 * link-address-list.tsx - 设置 → 连接 里的「线路 + 地址」列表。
 *
 * 每个地址的探测结果**直接跟在它后面**（括号右对齐），不单独占一块/一行
 * （用户 2026-12-05：`192.168.1.4:8790（91 ms）`，括号放最右边才整齐；
 * 探测中的状态也不许再占一行，放在「线路」那行的最右）。
 *
 * 延迟**每次开 App 只测一次**（`probeOnce` 按地址集合缓存到进程结束）：
 * 进出设置页、点刷新都不会重发请求；要重测就点「线路」行最右的「重新探测」。
 *
 * 显示顺序是**方案 A**（见 `sortProbeResults`）：类别顺序固定（局域网 → Tailscale →
 * 公网，或用户自定义的线路顺序），同类聚在一起、组内按速度，整组都不通的沉底。
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, View } from 'react-native';

import { Text } from '../../primitives/text';
import { classifyOrigin, type OriginKind } from '../../lib/origin-race';
import { linkRows, type LinkInput } from '../../lib/link';
import {
  PROBE_KIND_ORDER,
  addressLabel,
  cachedProbe,
  forgetProbe,
  probeOnce,
  sortProbeResults,
  type ProbeResult,
} from '../../lib/link-probe';

export function LinkAddressList({
  input,
  kindOrder = PROBE_KIND_ORDER,
}: {
  input: LinkInput;
  /** 类别顺序：默认 局域网 → Tailscale → 公网；设置里自定义线路顺序时沿用那个。 */
  kindOrder?: readonly OriginKind[];
}) {
  // 手动重测计数器：点「重新探测」+1，配合 forgetProbe() 触发一次新探测。
  const [attempt, setAttempt] = useState(0);
  const [settled, setSettled] = useState<{ key: string; results: ProbeResult[] } | null>(null);

  // 探测对象 = 所有已知地址（当前 + 备用 + 学到的）。
  const urls = useMemo(() => {
    const unique = new Set<string>();
    for (const url of [input.baseUrl, input.altBaseUrl, ...(input.origins ?? [])]) {
      if (typeof url === 'string' && url.length > 0) unique.add(url);
    }
    return [...unique];
  }, [input.altBaseUrl, input.baseUrl, input.origins]);
  const signature = urls.join('|');
  const key = signature + '#' + attempt;

  useEffect(() => {
    if (signature.length === 0) return;
    // 这次启动已经测过：直接用缓存，不再发请求。
    if (cachedProbe(signature) !== null) return;
    let alive = true;
    void probeOnce(signature.split('|'), classifyOrigin).then((found) => {
      if (alive) setSettled({ key, results: found });
    });
    return () => {
      alive = false;
    };
  }, [key, signature]);

  const cached = signature.length > 0 ? cachedProbe(signature) : null;
  const results = settled !== null && settled.key === key ? settled.results : cached ?? [];
  const busy = signature.length > 0 && cached === null && (settled === null || settled.key !== key);

  const reprobe = useCallback(() => {
    if (signature.length === 0) return;
    forgetProbe(signature);
    setSettled(null);
    setAttempt((value) => value + 1);
  }, [signature]);

  const rows = linkRows(input);
  // 用 linkRows 自己标的 `address` 判断，不靠标签里有没有「地址」二字 ——
  // 线路名改成「樱花 frp」之后那个判断就失效了（0.4.38 修正）。
  const isAddressRow = (row: { address?: boolean }) => row.address === true;
  const addressRows = rows.filter(isAddressRow);

  const probeByAddress = new Map<string, ProbeResult>();
  for (const result of results) probeByAddress.set(addressLabel(result.url), result);
  // 显示顺序 = 方案 A 的探测顺序；地址行按它重排，但仍留在原来的位置段里。
  const order = new Map<string, number>();
  for (const result of sortProbeResults(results, kindOrder)) {
    const label = addressLabel(result.url);
    if (!order.has(label)) order.set(label, order.size);
  }
  const sortedAddressRows = [...addressRows].sort(
    (left, right) =>
      (order.get(left.value) ?? Number.MAX_SAFE_INTEGER) - (order.get(right.value) ?? Number.MAX_SAFE_INTEGER),
  );
  const queue = [...sortedAddressRows];
  const displayRows = rows.map((row) => (isAddressRow(row) ? (queue.shift() ?? row) : row));

  return (
    <View>
      {displayRows.map((row) => {
        const address = isAddressRow(row);
        const probe = address ? probeByAddress.get(row.value) : undefined;
        const suffix = address
          ? probe === undefined
            ? ''
            : probe.ok
              ? '（' + (probe.ms ?? 0) + ' ms）'
              : // 失败一律写「超时」：用户 2026-12-05 要求统一。
                '（超时）'
          : '';
        const colour = address && probe?.ok === false ? 'text-destructive' : 'text-muted';
        const isRouteRow = !address && row.label === '线路';
        return (
          // 三列：名字（92）· 值（占满剩余、右对齐）· 结果（64，贴最右）。
          // 布局全用 inline style：uniwind 的 flex-1/items-end 在这台机器上没生效，
          // 之前值列没撑开，地址只能跟着内容走，和「（」之间就留着一段空白
          // （2026-12-05 截图）。inline style 不经过任何转换，一定生效。
          <View
            key={row.label}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 6 }}
          >
            <Text style={{ width: 92, fontSize: 11 }} className="text-muted" numberOfLines={1}>
              {row.label}
            </Text>
            <View style={{ flex: 1, alignItems: 'flex-end' }}>
              <Text
                style={{ fontSize: 11.5, textAlign: 'right' }}
                className="text-foreground"
                numberOfLines={address ? 1 : 2}
              >
                {row.value}
              </Text>
            </View>
            <View style={{ width: 64, alignItems: 'flex-end' }}>
              {isRouteRow ? (
                busy ? (
                  // 「…」是全角字符，往右挪一点才和数字的右边缘对齐。
                  <Text className="text-muted" numberOfLines={1} style={{ fontSize: 11, textAlign: 'right', marginRight: -6 }}>
                    探测中…
                  </Text>
                ) : (
                  // 探测只在开 App 时做一次；想重测点这里（用户 2026-12-05）。
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="重新探测各条线路的延迟"
                    hitSlop={8}
                    onPress={reprobe}
                    className="active:opacity-60"
                  >
                    <Text className="text-primary" numberOfLines={1} style={{ fontSize: 11, textAlign: 'right' }}>
                      重新探测
                    </Text>
                  </Pressable>
                )
              ) : (
                // 右对齐的是「字宽」，而全角「）」右边还有半个字符的空白 ——
                // 往右挪 6pt，括号的墨迹才和「重新探测」「自定义」落在同一条竖线上。
                // 等宽数字（tabular-nums）：113 / 274 / 999 三位的宽度一致，竖着看才齐。
                <Text
                  className={colour}
                  numberOfLines={1}
                  style={{ fontSize: 11, textAlign: 'right', marginRight: -6, fontVariant: ['tabular-nums'] }}
                >
                  {suffix}
                </Text>
              )}
            </View>
          </View>
        );
      })}
    </View>
  );
}
