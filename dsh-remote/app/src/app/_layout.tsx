import '../../global.css';

/**
 * Root layout: gesture handler + safe area + the expo-router stack.
 *
 * The chat route (session/[id]) is owned by app-chat; it draws its own header,
 * so the stack header is hidden globally. Colors come from the uniwind theme
 * tokens (src/styles/theme.css) so light and dark both work.
 */

import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useResolveClassNames, useUniwind } from 'uniwind';

import { useRemoteStore } from '../lib/store';
import { applyTheme, hydrateAppearance } from '../lib/appearance-store';
import { AlertHost } from '../components/common/alert-host';
import { AppUpdatePrompt } from '../components/common/app-update-prompt';
import { voicePermissionPending } from '../lib/voice';
import { listReferencedDraftImageUris } from '../lib/drafts';
import { pruneOrphanDraftImages } from '../lib/draft-images';

export default function RootLayout() {
  const { theme } = useUniwind();
  const { backgroundColor } = useResolveClassNames('bg-background');
  const background = typeof backgroundColor === 'string' ? backgroundColor : '#0e0f13';

  // 外观 settings (wallpaper / frost / see-through blocks / accent) live in
  // AsyncStorage; the theme variables are pushed into uniwind once they are read,
  // and again whenever the theme flips so both variants stay written.
  useEffect(() => {
    void hydrateAppearance();
  }, []);

  // 启动清扫草稿图片：只留草稿还在引用的那些（发送／移除后不会残留）。
  useEffect(() => {
    void listReferencedDraftImageUris().then((uris) => {
      // 读不出来（null）就先不删，免得误删还要用的图片。
      if (uris !== null) pruneOrphanDraftImages(uris);
    });
  }, []);
  useEffect(() => {
    applyTheme();
  }, [theme]);

  // Re-validate the link and re-open the active session when coming back from
  // the background (protocol 6.3).
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      // The microphone permission activity briefly pauses Android. Reopening
      // the session here would unmount the composer just as recording starts.
      if (state === 'active' && !voicePermissionPending()) void useRemoteStore.getState().actions.resume();
      // Presence decides who owns a prompt: while this app is on screen the host
      // keeps questions here instead of opening a desktop card that the phone
      // could never close.
      void useRemoteStore.getState().actions.setPresence(state === 'active');
    });
    // The host forgets presence after 90 s, so a screen that stays on keeps saying so.
    const heartbeat = setInterval(() => {
      if (AppState.currentState === 'active') void useRemoteStore.getState().actions.setPresence(true);
    }, 30_000);
    return () => {
      subscription.remove();
      clearInterval(heartbeat);
    };
  }, []);

  // A launch (or a reconnect) happens long after the effect above ran, when there
  // was still no client to report through.
  const status = useRemoteStore((state) => state.connection.status);
  useEffect(() => {
    if (status !== 'connected') return;
    void useRemoteStore.getState().actions.setPresence(AppState.currentState === 'active');
  }, [status]);

  return (
    <KeyboardProvider>
      <GestureHandlerRootView style={{ flex: 1, backgroundColor: background }}>
        <SafeAreaProvider>
        <StatusBar style={theme === 'dark' ? 'light' : 'dark'} />
        <Stack
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: background },
            animation: 'slide_from_right',
          }}
        >
          <Stack.Screen name="index" options={{ animation: 'fade' }} />
          <Stack.Screen name="sessions" options={{ animation: 'fade' }} />
          <Stack.Screen name="settings" />
          <Stack.Screen name="workbuddy-check" />
          <Stack.Screen name="archive-cleanup" />
          <Stack.Screen name="pair" options={{ animation: 'fade' }} />
          <Stack.Screen name="session/[id]" options={{ headerShown: false }} />
        </Stack>
        <AlertHost />
        <AppUpdatePrompt />
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </KeyboardProvider>
  );
}
