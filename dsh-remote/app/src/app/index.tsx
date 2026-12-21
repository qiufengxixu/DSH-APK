/**
 * Connect / pair screen (protocol 1.2, 1.3).
 *
 * On launch: restore the persisted token (GET /v1/health + GET /v1/host). If
 * that works the user lands on the session list, otherwise they can scan the
 * host QR code or type the address + six digit code by hand.
 */

import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView, View } from 'react-native';
import { Text } from '../primitives/text';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useResolveClassNames } from 'uniwind';

import { AppButton } from '../components/common/app-button';
import { ErrorBanner } from '../components/common/error-banner';
import { CloseIcon, ScanIcon, ServerIcon } from '../components/common/icons';
import { LoadingView, ScreenFrame } from '../components/common/screen';
import { Input } from '../components/input';
import { defaultDeviceName, loadConnectionMeta } from '../lib/config';
import { loadHosts } from '../lib/hosts';
import { markTileColorFor } from '../lib/appearance';
import { useAppearance } from '../lib/appearance-store';
import { describeError } from '../lib/errors';
import { isValidPairingCode, parsePairingUri, tryNormalizeBaseUrl } from '../lib/pairing';
import { useRemoteStore } from '../lib/store';

function BrandMark({ size = 64 }: { size?: number }) {
  // The tile is white, not `bg-surface`: it is the product mark's own background.
  // 设置 → 外观（底板透明）now decides how opaque it is, so a wallpaper is not
  // blocked by an opaque square — the whale itself is untouched.
  const opacity = useAppearance((state) => state.surfaceOpacity);
  return (
    <View
      className="items-center justify-center overflow-hidden rounded-[22px] border border-border"
      style={{ width: size, height: size, backgroundColor: markTileColorFor(opacity) }}
    >
      <Image
        source={require('../../assets/images/deepseek-mark.png')}
        style={{ width: size * 0.66, height: size * 0.66 }}
        resizeMode="contain"
        accessible={false}
      />
    </View>
  );
}

export default function ConnectScreen() {
  const params = useLocalSearchParams<{ u?: string; c?: string; h?: string; n?: string; alt?: string; k?: string; add?: string }>();
  const connection = useRemoteStore((state) => state.connection);
  const connect = useRemoteStore((state) => state.actions.connect);
  const { color: mutedColor } = useResolveClassNames('text-muted');
  /** 从设置页「添加电脑」进来：保留已有配对，只显示配对表单。 */
  const adding = params.add === '1';

  // A dshremote://pair link lands here with the payload in the route params;
  // read it once during the first render rather than in an effect.
  const initialPairing = useMemo(() => {
    const u = typeof params.u === 'string' ? params.u : undefined;
    if (!u) return null;
    return parsePairingUri(
      'dshremote://pair?u=' +
        encodeURIComponent(u) +
        (typeof params.c === 'string' ? '&c=' + encodeURIComponent(params.c) : '') +
        (typeof params.alt === 'string' ? '&alt=' + encodeURIComponent(params.alt) : '') +
        (typeof params.k === 'string' ? '&k=' + encodeURIComponent(params.k) : ''),
    );
  }, [params.alt, params.c, params.k, params.u]);

  const [phase, setPhase] = useState<'restoring' | 'failed' | 'form'>('restoring');
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [baseUrl, setBaseUrl] = useState(initialPairing?.baseUrl ?? '');
  const [code, setCode] = useState(initialPairing?.code ?? '');
  const [deviceName, setDeviceName] = useState(defaultDeviceName());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [scannerOpen, setScannerOpen] = useState(false);
  const [pairProgress, setPairProgress] = useState<{ phase: 'waiting-code' | 'waiting-approval'; verificationCode: string } | undefined>();
  const pairAbort = useRef<AbortController | null>(null);
  const [permission, requestPermission] = useCameraPermissions();
  const scannedRef = useRef(false);
  const submittingRef = useRef(false);
  const restoringRef = useRef<Promise<boolean> | null>(null);

  // A saved pairing opens the project list right away; the link is validated in
  // the background and the list shows the connection state itself (see the strip
  // in sessions.tsx). Only a first run — nothing paired yet — waits on anything.
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      if (initialPairing?.baseUrl && initialPairing.code) {
        setPhase('form');
        return;
      }
      const meta = await loadConnectionMeta();
      if (cancelled) return;
      if (adding) {
        if (meta !== null) setDeviceName(meta.deviceName);
        setPhase('form');
        return;
      }
      // 认证已失效 / 电脑端升级加密后要重新配对：直接显示配对表单，不能再
      // 自动跳回会话页（那样用户点了「去配对」也看不到表单）。
      if (useRemoteStore.getState().connection.needsPairing === true) {
        if (meta !== null) setBaseUrl((current) => current || meta.baseUrl);
        if (meta !== null) setDeviceName(meta.deviceName);
        setPhase('form');
        return;
      }
      // 多电脑：注册表里还有电脑时 meta 可能暂时为空（正在切换），不能当成没配对。
      const hosts = await loadHosts();
      if (cancelled) return;
      if (meta === null && hosts.length === 0) {
        setPhase('form');
        return;
      }
      if (meta !== null) {
        setBaseUrl((current) => current || meta.baseUrl);
        setDeviceName(meta.deviceName);
      }
      // Straight to the projects: restore() keeps running behind that screen,
      // which shows 「正在连接…」 and falls back to the cached snapshot if the
      // host does not answer.
      router.replace('/sessions');
      const request = useRemoteStore.getState().actions.restore();
      restoringRef.current = request;
      void request.catch(() => undefined);
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [adding, initialPairing?.baseUrl, initialPairing?.code, restoreAttempt]);

  const submit = useCallback(
    async (override?: { baseUrl?: string; altBaseUrl?: string; code?: string; hostKey?: string }) => {
      if (submittingRef.current) return;
      const rawBase = (override?.baseUrl ?? baseUrl).trim();
      const rawCode = (override?.code ?? code).trim();
      // A pasted pairing URI carries both the host address and the code.
      const parsed = rawBase.toLowerCase().startsWith('dshremote:') ? parsePairingUri(rawBase) : null;
      const targetBase = parsed?.baseUrl ?? tryNormalizeBaseUrl(rawBase) ?? '';
      const targetAlt = parsed?.altBaseUrl ?? override?.altBaseUrl ??
        (targetBase === initialPairing?.baseUrl ? initialPairing.altBaseUrl : undefined);
      const targetCode = rawCode || parsed?.code || '';
      if (!targetBase) {
        setError('请输入 Host 地址，例如 http://192.168.1.23:8790');
        return;
      }
      if (!isValidPairingCode(targetCode)) {
        setError('请输入 6 位数字配对码');
        return;
      }
      submittingRef.current = true;
      setBusy(true);
      setError(undefined);
      setPairProgress(undefined);
      const controller = new AbortController();
      pairAbort.current = controller;
      const hostKey = parsed?.hostKey ?? (targetBase === initialPairing?.baseUrl ? initialPairing?.hostKey : undefined);
      const pinnedHostKey = override?.hostKey ?? hostKey;
      try {
        await connect({
          baseUrl: targetBase,
          altBaseUrl: targetAlt,
          code: targetCode,
          deviceName,
          ...(pinnedHostKey ? { hostKey: pinnedHostKey } : {}),
          signal: controller.signal,
          onPairProgress: (progress) => {
            setPairProgress({ phase: progress.phase, verificationCode: progress.verificationCode });
          },
        });
        router.replace('/sessions');
      } catch (cause) {
        if (!controller.signal.aborted) setError(describeError(cause));
      } finally {
        setPairProgress(undefined);
        pairAbort.current = null;
        submittingRef.current = false;
        setBusy(false);
      }
    },
    [baseUrl, code, connect, deviceName, initialPairing],
  );

  // A deep-link pairing payload (forwarded by src/app/pair.tsx) connects
  // immediately, even when this screen was already mounted.
  const autoPairRef = useRef<string | null>(null);
  useEffect(() => {
    const u = typeof params.u === 'string' ? params.u : undefined;
    const c = typeof params.c === 'string' ? params.c : undefined;
    if (!u || !c || phase === 'restoring') return;
    const key = u + '|' + c + '|' + (params.alt ?? '');
    if (autoPairRef.current === key) return;
    let cancelled = false;
    // Defer so the connect screen can paint before the pairing request starts.
    const timer = setTimeout(() => {
      void (async () => {
        await restoringRef.current;
        if (cancelled) return;
        autoPairRef.current = key;
        await submit({ baseUrl: u, altBaseUrl: typeof params.alt === 'string' ? params.alt : undefined, code: c });
      })();
    }, 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [params.alt, params.c, params.u, phase, submit]);

  const openScanner = useCallback(() => {
    scannedRef.current = false;
    setError(undefined);
    setScannerOpen(true);
    if (!permission?.granted) void requestPermission();
  }, [permission?.granted, requestPermission]);

  const handleBarcode = useCallback(
    (result: BarcodeScanningResult) => {
      if (scannedRef.current) return;
      const info = parsePairingUri(typeof result?.data === 'string' ? result.data : '');
      if (!info) {
        scannedRef.current = true;
        setScannerOpen(false);
        setError('二维码内容无法识别，请扫描 DSH 配对页上的二维码');
        return;
      }
      if (!info.code) {
        scannedRef.current = true;
        setScannerOpen(false);
        setError('二维码里没有配对码，请在电脑上刷新配对页后重试');
        return;
      }
      scannedRef.current = true;
      setBaseUrl(info.baseUrl);
      setCode(info.code);
      setScannerOpen(false);
      void submit({ baseUrl: info.baseUrl, altBaseUrl: info.altBaseUrl, code: info.code, hostKey: info.hostKey });
    },
    [submit],
  );

  if (phase === 'restoring' || phase === 'failed') {
    return (
      <ScreenFrame>
        <ScrollView contentContainerClassName="grow items-center justify-center gap-5 px-8 py-8">
          <BrandMark size={72} />
          <Text className="text-2xl font-semibold text-foreground">DSH Remote</Text>
          {phase === 'restoring' ? (
            <LoadingView label="正在打开…" fill={false} />
          ) : (
            <View className="w-full max-w-[320px] gap-6">
              <View className="gap-2" accessibilityLiveRegion="polite">
                <Text className="text-center text-lg font-medium text-foreground">连接未恢复</Text>
                <Text className="text-center text-sm leading-5 text-muted">
                  {error ?? connection.error ?? '无法连接 Host，请检查网络后重试。'}
                </Text>
                {baseUrl ? <Text className="text-center text-xs leading-5 text-muted">{baseUrl}</Text> : null}
              </View>
              <View className="gap-3">
                <AppButton onPress={() => {
                  setError(undefined);
                  useRemoteStore.getState().actions.clearError();
                  setPhase('restoring');
                  setRestoreAttempt((attempt) => attempt + 1);
                }}>重试</AppButton>
                <AppButton variant="outline" onPress={() => {
                  setError(undefined);
                  useRemoteStore.getState().actions.clearError();
                  setPhase('form');
                }}>返回连接</AppButton>
              </View>
            </View>
          )}
        </ScrollView>
      </ScreenFrame>
    );
  }

  return (
    <ScreenFrame>
      <KeyboardAvoidingView
        className="flex-1"
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          contentContainerClassName="px-4 pb-8"
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <View className="items-center gap-3 pb-6 pt-6">
            <BrandMark />
            <Text className="text-[28px] font-semibold leading-8 text-foreground">DSH Remote</Text>
            <Text className="max-w-[300px] text-center text-sm leading-5 text-muted">
              用手机连接你的 DeepSeek Harness
            </Text>
          </View>

          <View className="gap-4 rounded-2xl border border-border bg-surface p-4">
            <View className="flex-row items-center gap-2">
              <ServerIcon size={16} color={typeof mutedColor === 'string' ? mutedColor : undefined} />
              <Text className="text-sm font-medium text-foreground">连接 Host</Text>
            </View>

            <Input
              label="Host 地址"
              placeholder="http://100.x.y.z:8790 或局域网 IP"
              value={baseUrl}
              onChangeText={(value) => {
                setBaseUrl(value);
                if (error) setError(undefined);
              }}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="next"
              disabled={busy}
            />

            <Input
              label="配对码"
              placeholder="6 位数字"
              value={code}
              onChangeText={(value) => {
                setCode(value.replace(/[^0-9]/g, '').slice(0, 6));
                if (error) setError(undefined);
              }}
              keyboardType="number-pad"
              maxLength={6}
              returnKeyType="done"
              disabled={busy}
              onSubmitEditing={() => void submit()}
            />

            <Input
              label="设备名称"
              placeholder="在电脑端设备列表里显示的名字"
              value={deviceName}
              onChangeText={setDeviceName}
              autoCapitalize="none"
              disabled={busy}
            />

            {pairProgress ? (
              <View className="gap-1 rounded-xl border border-primary/40 bg-primary/10 px-3 py-3">
                <Text className="text-sm font-medium text-foreground">等待电脑确认</Text>
                <Text className="text-2xl font-semibold tracking-[6px] text-foreground">{pairProgress.verificationCode}</Text>
                <Text className="text-xs leading-5 text-muted">核对电脑上的数字一致，再在电脑上点「允许」。</Text>
              </View>
            ) : null}

            {error ?? connection.error ? (
              <ErrorBanner message={error ?? connection.error} />
            ) : null}

            <View className="gap-2 pt-1">
              <AppButton loading={busy && !pairProgress} onPress={() => void submit()}>
                {busy ? '连接中…' : '连接'}
              </AppButton>
              {pairProgress ? (
                <AppButton variant="secondary" onPress={() => pairAbort.current?.abort()}>
                  取消
                </AppButton>
              ) : (
                <AppButton variant="secondary" startIcon={ScanIcon} disabled={busy} onPress={openScanner}>
                  扫描二维码
                </AppButton>
              )}
            </View>
          </View>

          <Text className="mt-5 text-center text-xs leading-[18px] text-muted">
            支持局域网直连与 Tailscale 远程连接
            {'\n'}远程连接前，请先在手机打开 Tailscale
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>

      <Modal
        visible={scannerOpen}
        animationType="slide"
        onRequestClose={() => setScannerOpen(false)}
        statusBarTranslucent
      >
        <ScannerOverlay
          permissionGranted={permission?.granted === true}
          onRequestPermission={() => {
            void requestPermission();
          }}
          onClose={() => setScannerOpen(false)}
          onBarcodeScanned={handleBarcode}
        />
      </Modal>
    </ScreenFrame>
  );
}

function ScannerOverlay({
  permissionGranted,
  onRequestPermission,
  onClose,
  onBarcodeScanned,
}: {
  permissionGranted: boolean;
  onRequestPermission: () => void;
  onClose: () => void;
  onBarcodeScanned: (result: BarcodeScanningResult) => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <View className="flex-1 bg-black">
      {permissionGranted ? (
        <>
          <CameraView
            style={{ flex: 1 }}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={onBarcodeScanned}
          />
          <View className="absolute inset-0 items-center justify-center">
            <View className="h-60 w-60 rounded-3xl border-2 border-primary/80" />
            <Text className="mt-6 rounded-full bg-black/50 px-4 py-2 text-sm text-white">
              将电脑上的配对二维码放入框内
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭扫码"
            onPress={onClose}
            className="absolute right-5 h-11 w-11 items-center justify-center rounded-full bg-black/50"
            style={{ top: insets.top + 12 }}
          >
            <CloseIcon size={22} color="#ffffff" />
          </Pressable>
        </>
      ) : (
        <View className="flex-1 items-center justify-center gap-4 px-8">
          <Text className="text-center text-base text-white">需要相机权限才能扫描二维码</Text>
          <Text className="text-center text-sm text-white/70">
            也可以返回上一页，手动输入 Host 地址与配对码。
          </Text>
          <AppButton onPress={onRequestPermission}>允许使用相机</AppButton>
          <AppButton variant="secondary" onPress={onClose}>
            取消
          </AppButton>
        </View>
      )}
    </View>
  );
}
