/**
 * WorkBuddy gateway check — a secondary page opened from the WorkBuddy card.
 *
 * The settings card owns only the entry point. This page owns the password,
 * the manual check, the five probe rows, and the per-model / per-account
 * detail that answers "which model and which account is unavailable, and why".
 */

import { router } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { useResolveClassNames } from 'uniwind';

import { Text } from '../primitives/text';
import { Button } from '../components/button';
import { Input } from '../components/input/input';
import { BackIcon, ChevronDownIcon, ChevronRightIcon, RefreshIcon } from '../components/common/icons';
import { ScreenFrame, ScreenTitle, SectionCard } from '../components/common/screen';
import {
  Menu,
  MenuContent,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from '../components/menu/menu';
import { describeError } from '../lib/errors';
import { useRemoteStore } from '../lib/store';
import { loadWorkBuddyCheck, saveWorkBuddyCheck } from '../lib/workbuddy-cache';
import type { WorkBuddyCheck, WorkBuddyCreditDetail, WorkBuddyModelDetail } from '../lib/types';
import {
  workbuddyAccountText,
  workbuddyCheckedAtLabel,
  workbuddyCreditExpiryLabel,
  workbuddyCreditLine,
  workbuddyCreditNumber,
  workbuddyCreditSort,
  workbuddyCreditSummary,
  workbuddyHasCreditDetails,
  workbuddyHasModelDetails,
  workbuddyModelStatus,
  workbuddyRealmLabel,
  workbuddyRows,
  WORKBUDDY_CREDIT_SORT_DEFAULT,
  type WorkBuddyCreditSort,
  type WorkBuddyCreditSortKey,
  type WorkBuddyCreditSortOrder,
  type WorkBuddyRow,
} from '../lib/workbuddy';

function CheckRow({ row }: { row: WorkBuddyRow }) {
  const mark = row.state === 'ok' ? '✓' : row.state === 'fail' ? '✗' : '—';
  const tone = row.state === 'ok' ? 'text-success' : row.state === 'fail' ? 'text-destructive' : 'text-muted';
  const valueTone = row.state === 'fail' ? 'text-destructive' : row.state === 'skip' ? 'text-muted' : 'text-foreground';
  return (
    <View className="flex-row items-start justify-between gap-4 py-1.5">
      <Text className="text-sm text-muted">{row.label}</Text>
      <View className="flex-1 flex-row items-start justify-end gap-1.5">
        <Text className={`text-sm font-semibold ${tone}`}>{mark}</Text>
        <Text
          className={`flex-shrink text-right text-sm ${valueTone}`}
          style={{ fontVariant: ['tabular-nums'] }}
        >
          {row.value}
        </Text>
      </View>
    </View>
  );
}

/** One model plus every account that cannot serve it. */
function ModelRow({ row }: { row: WorkBuddyModelDetail }) {
  const mark = row.ready ? '✓' : '✗';
  const tone = row.ready ? 'text-success' : 'text-destructive';
  const meta = [
    workbuddyRealmLabel(row.realm),
    row.usable + '/' + row.total + ' 个账号可用',
    workbuddyModelStatus(row),
  ].filter((part) => part.length > 0).join(' · ');
  return (
    <View>
      <View className="flex-row items-start justify-between gap-3">
        <View className="min-w-0 flex-1">
          <Text className="text-sm text-foreground" numberOfLines={1}>{row.model}</Text>
          {/* 恢复时间只写在下面的账号行里：同一段时间在模型行再写一遍是重复的。 */}
          <Text className="mt-0.5 text-[11px] leading-4 text-muted" style={{ fontVariant: ['tabular-nums'] }}>
            {meta}
          </Text>
        </View>
        <Text className={`text-sm font-semibold ${tone}`}>{mark}</Text>
      </View>
      {row.detail.length > 0 ? (
        <View className="mt-1.5 gap-1.5 border-l border-border pl-3">
          {row.detail.map((account, index) => (
            // 两行式：邮箱/uid 一行，原因和恢复时间另起一行。并排时两边都放不下，
            // 左侧被省略号切掉、右侧「后恢复」被折成两半（0.4.55 及以前）。
            <View key={account.name + ':' + index} className="gap-0.5">
              <Text className="text-[11px] leading-4 text-muted">{account.name}</Text>
              <Text
                className="text-[11px] leading-4 text-destructive"
                style={{ fontVariant: ['tabular-nums'] }}
              >
                {workbuddyAccountText(account)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function ModelDetails({ check, pluginVersion }: { check: WorkBuddyCheck; pluginVersion?: string }) {
  const { color: mutedColor } = useResolveClassNames('text-muted');
  const [expanded, setExpanded] = useState(false);
  const models = check.models ?? [];
  if (models.length === 0) {
    if (check.mode === 'public') {
      return (
        <Text className="text-[11px] leading-4 text-muted">
          输入面板密码并重新检测，才能看到每个模型的账号明细。
        </Text>
      );
    }
    if (!workbuddyHasModelDetails(pluginVersion)) {
      return (
        <Text className="text-[11px] leading-4 text-muted">
          {'电脑端插件是 ' + (pluginVersion ?? '旧版') + '，模型明细需要 0.3.33；请在电脑上重启一次 DSH。'}
        </Text>
      );
    }
    return (
      <Text className="text-[11px] leading-4 text-muted">
        这次没有拿到模型明细；先看上面的失败原因。
      </Text>
    );
  }
  const unavailable = models.filter((row) => !row.ready);
  const usable = models.filter((row) => row.ready);
  const partial = usable.filter((row) => row.detail.length > 0).length;
  const failedRealms = check.summary?.modelRealmErrors ?? [];
  const cnCount = check.summary?.modelsCn ?? models.filter((row) => row.realm === 'cn').length;
  const intlCount = check.summary?.modelsIntl ?? models.filter((row) => row.realm === 'intl').length;
  const hasRealmCounts =
    check.summary?.modelsCn !== undefined ||
    check.summary?.modelsIntl !== undefined ||
    models.some((row) => row.realm === 'cn' || row.realm === 'intl');
  const realmText = hasRealmCounts
    ? '（国内版 ' + (failedRealms.includes('cn') ? '—' : cnCount) +
      ' · 国际版 ' + (failedRealms.includes('intl') ? '—' : intlCount) + '）'
    : '';
  const statusText = unavailable.length === 0 && partial === 0
    ? '全部可用'
    : usable.length + ' 个可用' +
      (unavailable.length > 0 ? ' · ' + unavailable.length + ' 个不可用' : '') +
      (partial > 0 ? ' · ' + partial + ' 个部分限流' : '');
  const countText = '共 ' + models.length + ' 个模型' + realmText + ' · ' + statusText;
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={countText + (expanded ? '，已展开' : '，已收起')}
        onPress={() => setExpanded((value) => !value)}
        disabled={usable.length === 0}
        className="min-h-12 flex-row items-center justify-between gap-2 active:opacity-60"
      >
        <Text className="min-w-0 flex-1 text-[11px] leading-4 text-muted" numberOfLines={2}>
          {countText}
        </Text>
        {usable.length > 0 ? (
          expanded ? (
            <ChevronDownIcon size={18} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
          ) : (
            <ChevronRightIcon size={18} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
          )
        ) : null}
      </Pressable>
      {unavailable.length > 0 ? (
        <View className="mt-2.5">
          {unavailable.map((row, index) => (
            <View key={row.model + ':' + (row.realm ?? '')} className={index === 0 ? '' : 'mt-2.5 border-t border-border pt-2.5'}>
              <ModelRow row={row} />
            </View>
          ))}
        </View>
      ) : null}
      {expanded && usable.length > 0 ? (
        <View className="mt-2.5">
          {usable.map((row, index) => (
            <View key={row.model + ':' + (row.realm ?? '')} className={index === 0 ? '' : 'mt-2.5 border-t border-border pt-2.5'}>
              <ModelRow row={row} />
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function CreditDetails({
  check,
  pluginVersion,
  sort,
}: {
  check: WorkBuddyCheck;
  pluginVersion?: string;
  sort: WorkBuddyCreditSort;
}) {
  if (check.mode === 'public') {
    return (
      <Text className="text-[11px] leading-4 text-muted">
        输入面板密码并重新检测，才能查看账号积分。
      </Text>
    );
  }
  if (!workbuddyHasCreditDetails(pluginVersion) && check.credits === undefined) {
    return (
      <Text className="text-[11px] leading-4 text-muted">
        {'电脑端插件是 ' + (pluginVersion ?? '旧版') + '，账号积分需要 0.3.36；请在电脑上重启一次 DSH。'}
      </Text>
    );
  }
  const credits = check.credits;
  if (credits === undefined) {
    return (
      <Text className="text-[11px] leading-4 text-muted">
        这次没有拿到账号积分；先看上面的失败原因。
      </Text>
    );
  }
  if (credits.length === 0) {
    return <Text className="text-[11px] leading-4 text-muted">账号列表里没有账号。</Text>;
  }
  const summary = workbuddyCreditSummary(credits, check.checkedAt);
  const countText = summary.ok === summary.accounts
    ? summary.accounts + ' 个账号'
    : summary.ok + '/' + summary.accounts + ' 个账号有数据';
  const header = summary.ok === 0
    ? '账号积分刷新失败'
    : countText +
      ' · 剩余 ' + workbuddyCreditNumber(summary.remain) + ' 分' +
      ' · ' + (summary.soon > 0
        ? '30 天内到期 ' + workbuddyCreditNumber(summary.soon) + ' 分'
        : '30 天内无到期');
  return (
    <View>
      <Text className="text-[11px] leading-4 text-muted" style={{ fontVariant: ['tabular-nums'] }}>
        {header}
      </Text>
      <CreditList credits={credits} checkedAt={check.checkedAt} sort={sort} />
    </View>
  );
}

function CreditList({
  credits,
  checkedAt,
  sort,
}: {
  credits: WorkBuddyCreditDetail[];
  checkedAt: number;
  sort: WorkBuddyCreditSort;
}) {
  const ordered = useMemo(() => workbuddyCreditSort(credits, sort), [credits, sort]);
  const dateLabels = useMemo(
    () => Array.from(new Set(ordered.flatMap((row) => {
      if (row.error !== undefined) return [];
      const line = workbuddyCreditLine(row);
      if (line.kind !== 'expiry' || line.expiresAt === null) return [];
      return [workbuddyCreditExpiryLabel(line.expiresAt, checkedAt)];
    }))),
    [ordered, checkedAt]
  );
  const [widths, setWidths] = useState<Record<string, number>>({});
  const measure = useCallback((label: string, width: number) => {
    if (!Number.isFinite(width) || width <= 0) return;
    setWidths((current) => current[label] === width ? current : { ...current, [label]: width });
  }, []);
  const measured = dateLabels
    .map((label) => widths[label])
    .filter((value): value is number => typeof value === 'number' && value > 0);
  const maxWidth = Math.max(0, ...measured);
  const dateWidth = maxWidth > 0 ? Math.ceil(maxWidth) : 152;
  return (
    <View>
      {dateLabels.map((label) => (
        <Text
          key={label}
          className="text-[11px] leading-4 text-muted"
          style={{ position: 'absolute', opacity: 0, left: 0, top: 0, fontVariant: ['tabular-nums'] }}
          numberOfLines={1}
          pointerEvents="none"
          onLayout={(event) => measure(label, event.nativeEvent.layout.width)}
        >
          {label}
        </Text>
      ))}
      <View className="mt-2.5">
        {ordered.map((row, index) => (
          <View key={row.name + ':' + index} className={index === 0 ? '' : 'mt-2.5 border-t border-border pt-2.5'}>
            <CreditRow row={row} checkedAt={checkedAt} dateWidth={dateWidth} />
          </View>
        ))}
      </View>
    </View>
  );
}

function CreditAccountName({ row }: { row: WorkBuddyCreditDetail }) {
  const realmLabel = workbuddyRealmLabel(row.realm);
  return (
    <View className="min-w-0 flex-1 flex-row items-baseline gap-1">
      <Text className="min-w-0 shrink text-sm text-foreground" numberOfLines={1}>{row.name}</Text>
      {realmLabel.length > 0 ? (
        <Text className="shrink-0 text-[10px] leading-4 text-muted">（{realmLabel}）</Text>
      ) : null}
    </View>
  );
}

function CreditRow({
  row,
  checkedAt,
  dateWidth,
}: {
  row: WorkBuddyCreditDetail;
  checkedAt: number;
  dateWidth: number;
}) {
  if (row.error !== undefined) {
    return (
      <View>
        <CreditAccountName row={row} />
        <Text className="mt-0.5 text-[11px] leading-4 text-destructive">{row.error}</Text>
      </View>
    );
  }
  const line = workbuddyCreditLine(row);
  return (
    <View>
      <View className="flex-row items-baseline justify-between gap-2">
        <CreditAccountName row={row} />
        <Text
          className="text-sm font-semibold text-foreground"
          style={{ fontVariant: ['tabular-nums'] }}
        >
          {workbuddyCreditNumber(row.remain)}
        </Text>
      </View>
      {line.kind === 'none' ? (
        <Text className="mt-0.5 text-[11px] leading-4 text-muted">没有到期包</Text>
      ) : (
        <View className="mt-0.5 flex-row items-baseline">
          <Text className="text-[11px] leading-4 text-muted">
            {line.kind === 'expiry' ? '最近到期' : '不过期'}
          </Text>
          <Text
            className="ml-2 text-[11px] leading-4 text-muted"
            style={{ fontVariant: ['tabular-nums'] }}
          >
            {workbuddyCreditNumber(line.amount) + ' 分'}
          </Text>
          {line.kind === 'expiry' ? (
            <>
              <View className="flex-1" />
              <Text
                className="text-left text-[11px] leading-4 text-muted"
                style={{ width: dateWidth, fontVariant: ['tabular-nums'] }}
                numberOfLines={1}
              >
                {workbuddyCreditExpiryLabel(line.expiresAt, checkedAt)}
              </Text>
            </>
          ) : null}
        </View>
      )}
    </View>
  );
}

function CreditSortMenu({
  value,
  onChange,
}: {
  value: WorkBuddyCreditSort;
  onChange: (next: WorkBuddyCreditSort) => void;
}) {
  const { color: mutedColor } = useResolveClassNames('text-muted');
  return (
    <Menu>
      <MenuTrigger accessibilityLabel="排序账号积分">
        <View className="min-h-8 flex-row items-center gap-1 px-1 active:opacity-60">
          <Text className="text-[11px] text-muted">排序</Text>
          <ChevronDownIcon size={14} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
        </View>
      </MenuTrigger>
      <MenuContent align="end" width={200}>
        <MenuLabel>排序方式</MenuLabel>
        <MenuRadioGroup
          value={value.key}
          onValueChange={(next) => onChange({ ...value, key: next as WorkBuddyCreditSortKey })}
        >
          <MenuRadioItem value="realm" closeOnSelect={false}>国内 / 国外</MenuRadioItem>
          <MenuRadioItem value="expiry" closeOnSelect={false}>到期时间</MenuRadioItem>
          <MenuRadioItem value="credits" closeOnSelect={false}>积分多少</MenuRadioItem>
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuLabel>顺序</MenuLabel>
        <MenuRadioGroup
          value={value.order}
          onValueChange={(next) => onChange({ ...value, order: next as WorkBuddyCreditSortOrder })}
        >
          <MenuRadioItem value="asc" closeOnSelect={false}>正序</MenuRadioItem>
          <MenuRadioItem value="desc" closeOnSelect={false}>倒序</MenuRadioItem>
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

export default function WorkBuddyCheckScreen() {
  const connection = useRemoteStore((state) => state.connection);
  const host = useRemoteStore((state) => state.host);
  const actions = useRemoteStore((state) => state.actions);
  const { color: mutedColor } = useResolveClassNames('text-muted');
  const canAct = connection.status === 'connected';
  const supported = host?.capabilities?.workbuddy === true;
  const pluginVersion = host?.pluginVersion;
  const [password, setPassword] = useState('');
  const [check, setCheck] = useState<WorkBuddyCheck | undefined>();
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const inFlight = useRef(false);
  const [creditSort, setCreditSort] = useState<WorkBuddyCreditSort>(WORKBUDDY_CREDIT_SORT_DEFAULT);
  // 上次检测的结果（只在退出 App 后才算「旧的」）：读出来先显示，
  // 并标「上次检测」，避免旧结果被当成刚测的。
  const [restored, setRestored] = useState(false);

  useEffect(() => {
    let active = true;
    void loadWorkBuddyCheck().then((saved) => {
      if (!active || saved === undefined) return;
      setCheck((current) => current ?? saved);
      setRestored(true);
    });
    return () => {
      active = false;
    };
  }, []);

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace('/settings');
  }, []);

  const run = useCallback(async () => {
    if (inFlight.current || !canAct) return;
    inFlight.current = true;
    setChecking(true);
    setError(undefined);
    setCheck(undefined);
    setRestored(false);
    try {
      const result = await actions.checkWorkBuddy(password);
      setCheck(result);
      void saveWorkBuddyCheck(result);
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      inFlight.current = false;
      setChecking(false);
    }
  }, [actions, canAct, password]);

  const rows = workbuddyRows(check);

  return (
    <ScreenFrame>
      <ScreenTitle
        title="网关检测"
        subtitle="WorkBuddy 网关、模型与积分"
        left={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回设置"
            hitSlop={8}
            onPress={goBack}
            className="h-10 w-10 items-center justify-center rounded-full active:opacity-60"
          >
            <BackIcon size={24} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
          </Pressable>
        }
      />

      <ScrollView contentContainerClassName="gap-3 px-5 pb-10" showsVerticalScrollIndicator={false}>
        {!supported ? (
          <SectionCard title="网关检测">
            <Text className="text-sm text-foreground">这台电脑的插件还没有网关检测。</Text>
            <Text className="mt-1 text-[11px] leading-4 text-muted">
              需要插件 0.3.33 或更新版本，并在电脑上重启一次 DSH。
            </Text>
          </SectionCard>
        ) : (
          <>
            <SectionCard title="检测">
              <Input
                value={password}
                onChangeText={setPassword}
                placeholder="面板密码"
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                textContentType="none"
                importantForAutofill="no"
                disabled={checking || !canAct}
                accessibilityLabel="WorkBuddy 面板密码"
              />
              <Text className="mt-1.5 text-[11px] leading-4 text-muted">
                密码只用于这次检测，插件不保存，也不写入手机存储。
              </Text>
              <View className="mt-3 flex-row items-center justify-between gap-3">
                <Text className="text-[11px] text-muted">
                  {check ? (restored ? '上次检测于 ' : '检测于 ') + workbuddyCheckedAtLabel(check) : '尚未检测'}
                </Text>
                <Button
                  size="sm"
                  variant="secondary"
                  startIcon={RefreshIcon}
                  disabled={!canAct || checking}
                  onPress={() => void run()}
                >
                  {checking ? '检测中…' : check ? '重新检测' : '检测网关'}
                </Button>
              </View>
              {checking ? (
                <Text className="mt-2 text-[11px] text-muted" accessibilityLiveRegion="polite">
                  检测中…
                </Text>
              ) : null}
              {error ? (
                <Text className="mt-2 text-[11px] leading-4 text-destructive">{error}</Text>
              ) : null}
              {!canAct ? (
                <Text className="mt-2 text-[11px] text-muted">需要连接电脑才能检测。</Text>
              ) : null}
            </SectionCard>

            {check ? (
              <SectionCard title="网关状态">
                {rows.map((row) => (
                  <CheckRow key={row.id} row={row} />
                ))}
              </SectionCard>
            ) : null}

            {check ? (
              <SectionCard title="模型明细">
                <ModelDetails check={check} pluginVersion={pluginVersion} />
              </SectionCard>
            ) : null}

            {check && (check.credits !== undefined || workbuddyHasCreditDetails(pluginVersion)) ? (
              <SectionCard
                title="账号积分"
                right={<CreditSortMenu value={creditSort} onChange={setCreditSort} />}
              >
                <CreditDetails check={check} pluginVersion={pluginVersion} sort={creditSort} />
              </SectionCard>
            ) : null}
          </>
        )}
      </ScrollView>
    </ScreenFrame>
  );
}
