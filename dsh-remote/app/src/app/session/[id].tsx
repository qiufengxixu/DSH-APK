import { MessageActionsProvider } from '../../components/chat/message-actions';
import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View, useWindowDimensions } from "react-native";
import { Alert } from "../../lib/app-alert";
import { BlurTargetView } from "expo-blur";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";

import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
} from "../../components/menu";
import {
  ApprovalSheet,
  ArchiveBanner,
  ArchiveProgressOverlay,
  ChatHeader,
  ChatSkeleton,
  Composer,
  ConnectionBanner,
  DownloadProgressOverlay,
  EmptyChat,
  ErrorToast,
  KeyboardAvoider,
  MessageList,
  ModelPicker,
  NodePanel,
  NoticeToast,
  QuestionSheet,
  QueueStrip,
  RunStatsBar,
  UsageSheet,
  defaultSelection,
  modelChipLabel,
  normalizeModelCatalog,
  selectionKey,
  shortenPath,
  type MessageListHandle,
} from "../../components/chat";
import { AppButton } from "../../components/common/app-button";
import { EmptyState } from "../../components/common/empty-state";
import { appendQuote } from "../../lib/quote";
import { useRemoteStore } from "../../lib/store";
import { useArchive } from "../../lib/use-archive";
import { formatDateTime } from "../../lib/format";
import { archiveSummary, isArchiveStale } from "../../lib/archive-format";
import { describeError } from "../../lib/errors";
import { ScreenBackdrop } from "../../components/common/screen-backdrop";
import { contextOccupancy, deriveSessionUsage, formatSessionTotal, sessionUsageRows } from "../../lib/session-usage";
import type { ModelSelection, PromptImage, QuestionAnswerPayload } from "../../lib/types";
import { buildStreamingRow, buildTranscript, createTranscriptProjector } from "../../lib/transcript";
import { buildTurnNodes, type TurnNode } from "../../lib/transcript-nodes";
import { sessionSubagents } from "../../lib/projects";
import { TaskPanel } from "../../components/chat/task-panel";
import { SessionFilesProvider } from "../../components/chat/session-files";
import { SubagentSheet } from "../../components/chat/subagent-sheet";
import { taskPanelMaxHeight } from '../../lib/chat-layout';
import { keepExistingDraftImages } from '../../lib/draft-images';
import {
  clearDraft,
  clearDraftImages,
  loadDraft,
  loadDraftImages,
  saveDraft,
  saveDraftImages,
} from '../../lib/drafts';
import { DEFAULT_VIEW_PREFS, loadViewPrefs, saveViewPrefs } from '../../lib/view-prefs';

/** Resolves expo-router's string | string[] param into a plain id. */
function useSessionIdParam(): string | undefined {
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const raw = params.id;
  return Array.isArray(raw) ? raw[0] : raw;
}

/** The route id of a chat that has no host session yet. */
const DRAFT_SESSION_ID = 'new';

/**
 * Where a draft chat should be created: the project picked on the list screen.
 * A draft is created on the first sent message, so backing out leaves nothing on
 * the host (see the note in sessions.tsx).
 */
function useDraftTarget(): { workspaceId?: string; cwd?: string } {
  const params = useLocalSearchParams<{ workspaceId?: string; cwd?: string }>();
  return {
    workspaceId: typeof params.workspaceId === 'string' && params.workspaceId.length > 0 ? params.workspaceId : undefined,
    cwd: typeof params.cwd === 'string' && params.cwd.length > 0 ? params.cwd : undefined,
  };
}

/** The overflow trigger: three quiet dots. */
function MoreDots() {
  return (
    <View className="flex-row items-center gap-[3px]">
      <View className="size-1 rounded-full bg-muted" />
      <View className="size-1 rounded-full bg-muted" />
      <View className="size-1 rounded-full bg-muted" />
    </View>
  );
}

/** How many 加载更早 pages the node drawer pulls in while it is open. */
const NODE_FILL_PAGES = 10;

/**
 * The chat screen: a live transcript of the open DSH session, a text composer
 * that turns into a stop button while a turn runs, and the blocking approval
 * card whenever the host needs a decision.
 */
const NO_IMAGES: PromptImage[] = [];

export default function SessionScreen() {
  const sessionId = useSessionIdParam();
  const draftTarget = useDraftTarget();
  const isDraft = sessionId === DRAFT_SESSION_ID;
  const blurTarget = useRef<ComponentRef<typeof View> | null>(null);
  const insets = useSafeAreaInsets();
  const [headerHeight, setHeaderHeight] = useState(insets.top + 56);
  const { height: windowHeight } = useWindowDimensions();
  const [viewportHeight, setViewportHeight] = useState(0);
  const [footerHeight, setFooterHeight] = useState(0);
  const listRef = useRef<MessageListHandle>(null);
  /** Whether the list is pinned to the newest message (message-scroller's state). */
  const followingRef = useRef(true);

  const teamTasks = useRemoteStore((state) => state.current.teamTasks);
  const todos = useRemoteStore((state) => state.current.todos);
  const usageBase = useRemoteStore((state) => state.current.usageBase);
  const contextUsage = useRemoteStore((state) => state.current.contextUsage);
  const title = useRemoteStore((state) => state.current.title);
  const running = useRemoteStore((state) => state.current.running);
  const events = useRemoteStore((state) => state.current.events);
  const streaming = useRemoteStore((state) => state.current.streaming);
  const pendingUser = useRemoteStore((state) => state.current.pendingUser);
  const imagePreviews = useRemoteStore((state) => state.current.imagePreviews);
  const [visit, setVisit] = useState(0);
  const pendingApprovals = useRemoteStore((state) => state.current.pendingApprovals);
  const pendingQuestions = useRemoteStore((state) => state.current.pendingQuestions);
  const loading = useRemoteStore((state) => state.current.loading);
  const hasMore = useRemoteStore((state) => state.current.hasMore);
  const sessionError = useRemoteStore((state) => state.current.error);
  const model = useRemoteStore((state) => state.current.model);
  // 新对话（还没创建会话）选的模型先存在这儿，创建后立刻应用（2026-12-06）。
  const draftModel = useRemoteStore((state) => state.draftModel);
  const commands = useRemoteStore((state) => state.current.commands);
  const cwd = useRemoteStore((state) => state.current.cwd);
  const models = useRemoteStore((state) => state.models);
  const teamEnabled = useRemoteStore((state) => state.current.teamEnabled);
  const sessions = useRemoteStore((state) => state.sessions);
  const sessionsLoading = useRemoteStore((state) => state.sessionsLoading);
  const sessionsError = useRemoteStore((state) => state.sessionsError);
  const connection = useRemoteStore((state) => state.connection);
  const host = useRemoteStore((state) => state.host);
  const offlineSince = useRemoteStore((state) => state.offlineSince);
  const liveSessionId = useRemoteStore((state) => state.current.sessionId);
  const archives = useRemoteStore((state) => state.archives);
  const archiveBehind = useRemoteStore((state) => state.archiveBehind);
  const archiveJob = useRemoteStore((state) => state.archiveJob);
  const actions = useRemoteStore((state) => state.actions);

  // The composer text, tagged with the session it belongs to. Keeping the tag in
  // the same state means switching sessions shows an empty field without a reset
  // effect, and a restored draft can never land on the wrong conversation.
  const [draftState, setDraftState] = useState<{ sessionId?: string; text: string }>({ text: "" });
  // 待发送的图片和文字一样属于草稿：状态提在这里，草稿才能连图片一起保存（2026-12-05）。
  const [draftImageState, setDraftImageState] = useState<{ sessionId?: string; images: PromptImage[] }>({ images: [] });
  const draftImages = draftImageState.sessionId === sessionId ? draftImageState.images : NO_IMAGES;
  const setDraftImages = useCallback(
    (next: PromptImage[]) => setDraftImageState({ sessionId, images: next }),
    [sessionId],
  );
  const draft = draftState.sessionId === sessionId ? draftState.text : "";
  const setDraft = useCallback(
    (next: string | ((current: string) => string)) => {
      setDraftState((previous) => {
        const current = previous.sessionId === sessionId ? previous.text : "";
        return { sessionId, text: typeof next === "function" ? next(current) : next };
      });
    },
    [sessionId],
  );

  // Restore this conversation's draft once, unless the user already started
  // typing into the fresh field.
  useEffect(() => {
    if (!sessionId) return;
    let alive = true;
    void loadDraft(sessionId).then((text) => {
      if (!alive || !text) return;
      setDraftState((previous) => (previous.sessionId === sessionId && previous.text.length > 0
        ? previous
        : { sessionId, text }));
    });
    // 草稿里的图片（文件已不在的会被丢掉）。
    void loadDraftImages(sessionId).then((stored) => {
      const images = keepExistingDraftImages(stored);
      if (!alive || images.length === 0) return;
      setDraftImageState((previous) => (previous.sessionId === sessionId && previous.images.length > 0
        ? previous
        : { sessionId, images: images.map((image) => ({ ...image, data: '' })) }));
    });
    return () => { alive = false; };
  }, [sessionId]);

  // Persist shortly after typing stops; cleared on send.
  useEffect(() => {
    if (!sessionId || draftState.sessionId !== sessionId) return;
    const timer = setTimeout(() => { void saveDraft(sessionId, draftState.text); }, 250);
    return () => clearTimeout(timer);
  }, [draftState, sessionId]);

  // 图片清单同样延迟写：选图/删图不会每次都打一次存储。
  useEffect(() => {
    if (!sessionId || draftImageState.sessionId !== sessionId) return;
    const timer = setTimeout(() => { void saveDraftImages(sessionId, draftImageState.images); }, 250);
    return () => clearTimeout(timer);
  }, [draftImageState, sessionId]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [subagentsOpen, setSubagentsOpen] = useState(false);
  const [showTurns, setShowTurns] = useState(DEFAULT_VIEW_PREFS.showTurns);
  // 过程行默认显示（电脑端也是这样）；开关会记住，不再每次启动都悄悄关掉。
  const [showProcess, setShowProcess] = useState(DEFAULT_VIEW_PREFS.showProcess);
  // Per-message usage stays visible by default (the reader asked for it); the
  // menu toggle is there for anyone who wants a leaner footer.
  const [showMessageUsage, setShowMessageUsage] = useState(true);
  const [answering, setAnswering] = useState<string | null>(null);
  const [answeringQuestion, setAnsweringQuestion] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [nodesOpen, setNodesOpen] = useState(false);

  const connected = connection.status === "connected";
  const archiveEntry = sessionId ? archives[sessionId] : undefined;
  // 电脑上是不是又有新内容没下：SSE 的 seq（实时）+ 宿主时间戳（列表刷新后）两条判据。
  const archiveStale =
    (sessionId !== undefined && archiveBehind[sessionId] === true) ||
    isArchiveStale(archiveEntry, sessionId ? sessions.find((row) => row.sessionId === sessionId)?.updatedAt : undefined);
  /** 已经可以确定「现在就是连不上」：报错、还没开始连、或者这次启动来自离线缓存。 */
  const offlineKnown =
    connection.status === "error" || connection.status === "idle" || offlineSince !== undefined;
  /**
   * 什么时候走档案回放：没连上，而且**内存里没有这条会话的实时内容**。
   *
   * 判据刻意不看具体的连接状态：断网时重试循环会让状态在 connecting ↔ error 之间
   * 来回跳，拿它当开关会让「断网点开已下载的对话」时好时坏（0.4.27 实测：
   * 点进去是空的）。只要没连上就先试着读档案；读到了立刻显示，比空聊天页有用得多。
   *
   * 「正读到一半电脑关机」时内存里的事件比档案新，这时继续显示内存里的内容
   * （只多一条断线横幅），不要退回旧档案——那会像对话被吃掉了。
   */
  const liveLoaded = liveSessionId !== undefined && liveSessionId === sessionId && events.length > 0;
  const archiveMode = !connected && !isDraft && !liveLoaded;
  const archive = useArchive(sessionId, archiveMode, archiveEntry?.updatedAt);
  const replaying = archiveMode && archive.state.status === "ready";
  // 还在连的那几秒别急着说「没有离线档案」，先给骨架屏。
  const archiveMissing = archiveMode && archive.state.status === "none" && offlineKnown;
  const archivePending =
    archiveMode &&
    !replaying &&
    !archiveMissing &&
    (archive.state.status === "loading" || archive.state.status === "idle" || !offlineKnown);

  /** 下载：没档案就整段存，有档案只补新的（省流量）。 */
  const downloadArchive = (mode: "snapshot" | "follow") => {
    if (!sessionId || isDraft) return;
    void actions.archiveDownload(sessionId, mode).catch((error) => {
      Alert.alert("下载对话失败", describeError(error));
    });
  };

  /** 整段重下（覆盖现有档案）。只在这个按钮上做覆盖确认。 */
  const redownloadArchive = () => {
    if (!sessionId || archiveEntry === undefined) return;
    Alert.alert(
      "重新下载完整对话？",
      "会把现有档案整段重下并覆盖（" + formatDateTime(archiveEntry.savedAt) + " 的 " + archiveEntry.events + " 条）。只是想拿到新内容的话用「下载新内容」就够了。",
      [
        { text: "取消", style: "cancel" },
        {
          text: "重新下载",
          style: "destructive",
          onPress: () => {
            void actions.archiveRedownload(sessionId).catch((error) => {
              Alert.alert("下载对话失败", describeError(error));
            });
          },
        },
      ],
    );
  };

  const deleteArchive = () => {
    if (!sessionId || archiveEntry === undefined) return;
    Alert.alert("删除离线档案？", "删除后断网就看不了这个对话了（电脑上的记录不受影响）。", [
      { text: "取消", style: "cancel" },
      {
        text: "删除",
        style: "destructive",
        onPress: () => {
          void actions.archiveDelete(sessionId).catch((error) => {
            Alert.alert("删除失败", describeError(error));
          });
        },
      },
    ]);
  };
  // Only the focused screen owns a subscription. A parent remains mounted
  // while viewing a child task and must not take the shared store back.
  useFocusEffect(useCallback(() => {
    // A draft has no host subscription: nothing to follow and nothing to close.
    if (!sessionId || isDraft) return;
    followingRef.current = true;
    setVisit((value) => value + 1);
    return () => { void actions.closeSession(); };
  }, [actions, isDraft, sessionId]));

  // Open the session once the link is up. Kept apart from the focus effect on
  // purpose: a brief drop (screen off, backgrounded, SSE reconnect) must not
  // close the conversation and reload it. The store re-subscribes on its own.
  useEffect(() => {
    if (!sessionId || isDraft || !connected) return;
    if (useRemoteStore.getState().current.sessionId === sessionId) return;
    void actions.openSession(sessionId);
  }, [actions, connected, isDraft, sessionId]);

  const projectTranscript = useMemo(() => createTranscriptProjector(), []);
  // Finished rows only. The streaming tail is a separate row (streamingItem) so a
  // delta does not rebuild the transcript array, the display grouping or the
  // FlatList data — that per-frame work grew with the loaded history and made
  // long conversations stutter.
  const items = useMemo(
    () => projectTranscript(events, null, { pending: pendingUser, imagePreviews }),
    [events, pendingUser, imagePreviews, projectTranscript],
  );
  const streamingItem = useMemo(() => buildStreamingRow(items, streaming), [items, streaming]);
  // 离线档案回放：同一套 buildTranscript，只是事件来自文件。必须放在 items 之后
  // （在线分支要用 items），否则就是 useMemo 里的 TDZ。
  const archiveItems = useMemo(
    () => (archive.state.status === "ready" ? buildTranscript(archive.state.events) : []),
    [archive.state],
  );
  const displayItems = replaying ? archiveItems : items;
  // Whole-session tokens: the snapshot's baseline plus everything streamed since.
  // Pure local arithmetic — no request, so it costs nothing to keep live.
  const sessionUsage = useMemo(() => deriveSessionUsage(usageBase, displayItems), [usageBase, displayItems]);
  const sessionTokens = useMemo(() => formatSessionTotal(sessionUsage), [sessionUsage]);
  const contextMeter = useMemo(() => contextOccupancy(contextUsage), [contextUsage]);
  const usageRows = useMemo(
    () => (sessionUsage === undefined ? [] : sessionUsageRows(sessionUsage, contextUsage)),
    [contextUsage, sessionUsage],
  );
  const showUsage = useCallback(() => {
    if (sessionUsage === undefined) return;
    setUsageOpen(true);
  }, [sessionUsage]);
  // The 「节点」 outline: one row per user turn. Built only while the panel is
  // open, so streaming stays O(1) per delta.
  /**
   * Turns only exist for messages that are loaded, so opening the drawer pulls the
   * rest of the session in — otherwise the outline stops at whatever is on screen.
   */
  const [loadingAllNodes, setLoadingAllNodes] = useState(false);
  useEffect(() => {
    if (!nodesOpen) return;
    let cancelled = false;
    void (async () => {
      setLoadingAllNodes(true);
      try {
        for (let page = 0; page < NODE_FILL_PAGES; page += 1) {
          if (cancelled) return;
          const state = useRemoteStore.getState().current;
          if (state.hasMore === false || typeof state.cursor !== 'number' || state.cursor <= 0) break;
          await useRemoteStore.getState().actions.loadOlderHistory();
          if (cancelled) return;
          if (useRemoteStore.getState().current.hasMore === false) break;
        }
      } finally {
        if (!cancelled) setLoadingAllNodes(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [nodesOpen]);

  const nodes = useMemo(
    () => (nodesOpen
      ? buildTurnNodes(displayItems, { questions: pendingQuestions, approvals: pendingApprovals })
      : []),
    [displayItems, nodesOpen, pendingApprovals, pendingQuestions],
  );

  const groups = useMemo(() => normalizeModelCatalog(models), [models]);
  const selection: ModelSelection | undefined = model ?? (isDraft ? draftModel : undefined) ?? defaultSelection(models);
  const subagents = useMemo(() => sessionSubagents(sessions, sessionId), [sessions, sessionId]);
  const subtitleSource =
    cwd ?? draftTarget.cwd ?? sessions.find((row) => row.sessionId === sessionId)?.cwd ?? host?.defaultCwd;
  const subtitle = subtitleSource ? shortenPath(subtitleSource, 44) : undefined;
  const pendingApproval = pendingApprovals[0];
  // A pending question blocks tool execution entirely, so it renders first.
  const pendingQuestion = pendingQuestions[0];

  // 断网时连接错误已经由顶部的横幅（或「离线档案」条）说明了；再弹一次 toast 只会在
  // 每次自动重试失败时重复出现 —— 就是用户说的「反复弹出」。真正属于会话的错误照旧弹。
  const errorMessage = sessionError ?? (connected ? connection.error : undefined);

  // Errors are transient: fade the toast out on its own.
  useEffect(() => {
    if (!errorMessage) return;
    const timer = setTimeout(() => actions.clearError(), 7000);
    return () => clearTimeout(timer);
  }, [actions, errorMessage]);

  useEffect(() => {
    // 每次打开都重新取一次目录：供应商顺序/新增模型要跟电脑端一致，不能吃缓存。
    if (!pickerOpen) return;
    void actions.loadModels();
    if (connected) void actions.loadTeamMode();
  }, [actions, pickerOpen, connected]);

  // 两个「显示…」开关记住上次的选择：装新版/重启后不再自己关掉。
  useEffect(() => {
    let active = true;
    void loadViewPrefs().then((prefs) => {
      if (!active) return;
      setShowTurns(prefs.showTurns);
      setShowProcess(prefs.showProcess);
    });
    return () => {
      active = false;
    };
  }, []);

  const changeShowTurns = (next: boolean) => {
    setShowTurns(next);
    void saveViewPrefs({ showTurns: next, showProcess });
  };

  const changeShowProcess = (next: boolean) => {
    setShowProcess(next);
    void saveViewPrefs({ showTurns, showProcess: next });
  };

  useEffect(() => {
    if (!subagentsOpen || !connected) return;
    void actions.refreshSessions();
    const timer = setInterval(() => void actions.refreshSessions(), 5000);
    return () => clearInterval(timer);
  }, [actions, connected, subagentsOpen]);

  const send = (text: string, images?: PromptImage[]) => {
    const trimmed = text.trim();
    if (!trimmed && (images === undefined || images.length === 0)) return;
    setDraft("");
    // The text is on its way to the host: the draft has no reason to survive it.
    void clearDraft(sessionId);
    void clearDraftImages(sessionId);
    setDraftImageState({ sessionId, images: [] });
    listRef.current?.scrollToEnd();
    if (!isDraft) {
      void actions.sendPrompt(trimmed, { images });
      return;
    }
    // Draft chat: the session only exists once this first message is sent.
    void (async () => {
      try {
        const created = await actions.createSession({
          ...(draftTarget.workspaceId === undefined ? {} : { workspaceId: draftTarget.workspaceId }),
          ...(draftTarget.cwd === undefined ? {} : { cwd: draftTarget.cwd }),
        });
        await actions.openSession(created);
        router.replace({ pathname: '/session/[id]', params: { id: created } });
        // 新对话里选的模型：会话建好后马上应用，否则第一条消息会用默认模型。
        if (draftModel !== undefined) await actions.selectModel(draftModel).catch(() => undefined);
        await actions.sendPrompt(trimmed, { images });
      } catch (error) {
        Alert.alert('新建会话失败', describeError(error), [{ text: '好' }]);
      }
    })();
  };

  const quoteMessage = useCallback((text: string) => {
    setDraft(current => appendQuote(current, text));
    // 引用是往输入框里加一段，长对话里输入框可能在屏幕外：给一条轻提示，
    // 否则点了像没反应（用户 2026-12-07：选中文本后看不到引用）。
    actions.notify('已引用到输入框');
  }, [actions, setDraft]);

  const pickSuggestion = (text: string) => {
    setDraft(text);
    send(text);
  };

  // 选模型不再关闭：留在窗口里接着选推理等级 / 团队协作。
  const selectModel = (next: ModelSelection) => {
    if (selectionKey(next) === selectionKey(selection)) return;
    void actions.selectModel(next);
  };

  const selectReasoning = (effortId: string | undefined) => {
    if (!selection) return;
    const next: ModelSelection = {
      provider: selection.provider,
      model: selection.model,
      ...(effortId === undefined ? {} : { reasoningEffort: effortId }),
    };
    void actions.selectModel(next);
  };

  const changeTeamMode = (enabled: boolean) => {
    void actions.setTeamMode(enabled);
  };

  const handleFollowChange = useCallback((following: boolean) => {
    followingRef.current = following;
  }, []);

  const jumpToNode = useCallback((node: TurnNode) => {
    setNodesOpen(false);
    // A turn row always targets its prompt; the fallback only guards odd rows.
    if (node.targetId) listRef.current?.focusItem(node.targetId);
    else listRef.current?.scrollToEnd();
  }, []);

  // The message list shrinks when the keyboard opens; keep the newest message
  // in view unless the reader had scrolled up on purpose.
  const handleKeyboardInset = useCallback((inset: number) => {
    if (inset > 0 && followingRef.current) listRef.current?.scrollToEnd();
  }, []);

  const loadOlder = () => {
    if (!hasMore || loadingOlder) return;
    setLoadingOlder(true);
    void actions
      .loadOlderHistory()
      .finally(() => setLoadingOlder(false));
  };

  const answer = (decision: "allow" | "reject") => {
    if (!pendingApproval) return;
    const id = pendingApproval.id;
    setAnswering(id);
    void actions
      .answerApproval(id, decision)
      .finally(() => setAnswering((current) => (current === id ? null : current)));
  };

  const answerQuestion = (submission?: QuestionAnswerPayload) => {
    if (!pendingQuestion) return;
    const id = pendingQuestion.id;
    setAnsweringQuestion(id);
    void actions
      .answerQuestion(id, submission)
      .finally(() => setAnsweringQuestion((current) => (current === id ? null : current)));
  };

  // 离线档案回放时，「加载中 / 空对话」的判据换成档案的状态，否则会先闪一下
  // 「空对话」的建议列表再跳成档案。
  const showSkeleton = archivePending || (!replaying && loading && items.length === 0);
  const showEmpty = !archiveMode && !loading && !running && items.length === 0;

  return (
    <MessageActionsProvider key={sessionId} sessionId={sessionId ?? ''} onQuote={quoteMessage} showUsage={showMessageUsage}><SessionFilesProvider sessionId={sessionId}><View className="flex-1 bg-background">
      {/* 设置 → 外观 的壁纸：画在最底下。 */}
      <ScreenBackdrop />
      {replaying && archive.state.status === "ready" ? (
        // 离线回放：顶部只留一条「离线档案 · 保存于 …」，不再叠连接横幅。
        <View style={{ paddingTop: headerHeight }}>
          <ArchiveBanner
            entry={archive.state.entry}
            onRetry={() => void actions.resume()}
            retrying={connection.status === "connecting"}
          />
        </View>
      ) : (
        <View style={connected ? undefined : { paddingTop: headerHeight }}>
        <ConnectionBanner
          status={connection.status}
          error={connection.status === "error" ? connection.error : undefined}
          needsPairing={connection.needsPairing === true}
          onRepair={() => router.replace("/")}
          onRetry={() => void actions.resume()}
        />
        </View>
      )}
      <KeyboardAvoider
        className="flex-1"
        onInsetChange={handleKeyboardInset}
      >
        <View className="flex-1" onLayout={event => setViewportHeight(event.nativeEvent.layout.height)}>
        <BlurTargetView ref={blurTarget} style={{ flex: 1 }}>
        {showSkeleton ? (
          <View className="flex-1" style={{ paddingTop: headerHeight }}><ChatSkeleton /></View>
        ) : archiveMissing ? (
          <View className="flex-1" style={{ paddingTop: headerHeight, paddingBottom: footerHeight }}>
            <EmptyState
              title="这个对话没有离线档案"
              description="电脑没连上，这条对话又没有下载过，所以现在看不到内容。"
              action={<AppButton onPress={() => void actions.resume()}>重试连接</AppButton>}
            />
          </View>
        ) : showEmpty ? (
          <View className="flex-1" style={{ paddingTop: headerHeight, paddingBottom: footerHeight }}><EmptyChat onPick={pickSuggestion} /></View>
        ) : (
          <MessageList
            topInset={connected ? headerHeight + 16 : 0}
            bottomInset={footerHeight}
            key={sessionId + ':' + visit}
            ref={listRef}
            items={displayItems}
            running={replaying ? false : running}
            streamingItem={replaying ? undefined : streamingItem}
            showTurns={showTurns}
            showProcess={showProcess}
            hasMore={replaying ? false : hasMore}
            loadingOlder={replaying ? false : loadingOlder}
            onLoadOlder={replaying ? undefined : loadOlder}
            onFollowChange={handleFollowChange}
          />
        )}
        </BlurTargetView>
        {showSkeleton ? null : <View pointerEvents="box-none" className="absolute bottom-0 left-0 right-0" onLayout={event => setFooterHeight(event.nativeEvent.layout.height)}>
        {/* The task board belongs to the turn that is running: DSH keeps the
            todo projection afterwards, so an idle board read as a live
            「任务进度 0/11」 over finished work (and kept 10+ rows mounted). */}
        {running && !replaying ? <TaskPanel key={sessionId} value={todos} teamTasks={teamTasks} maxHeight={taskPanelMaxHeight(viewportHeight || windowHeight, headerHeight)} /> : null}
        <View pointerEvents="box-none">
        <QueueStrip />
        <RunStatsBar
          items={displayItems}
          sessionTokens={sessionTokens}
          contextPercent={replaying ? undefined : contextMeter?.percent}
          onUsagePress={sessionUsage === undefined ? undefined : showUsage}
        />
        {pendingQuestion && !replaying ? (
          <QuestionSheet
            key={pendingQuestion.id}
            question={pendingQuestion}
            submitting={answeringQuestion === pendingQuestion.id}
            pendingCount={pendingQuestions.length}
            onSubmit={answerQuestion}
            onDecline={() => answerQuestion()}
          />
        ) : null}
        {pendingApproval && !replaying ? (
          <ApprovalSheet
            approval={pendingApproval}
            submitting={answering === pendingApproval.id}
            pendingCount={pendingApprovals.length}
            onAllow={() => answer("allow")}
            onReject={() => answer("reject")}
          />
        ) : null}
        {showSkeleton || archiveMissing ? null : (
          <Composer
            blurTarget={blurTarget}
            value={draft}
            onValueChange={setDraft}
            images={draftImages}
            onImagesChange={setDraftImages}
            onSend={send}
            onStop={() => void actions.cancel()}
            running={replaying ? false : running}
            disabled={replaying ? true : (!sessionId || connection.status !== "connected")}
            placeholder={
              replaying
                ? "电脑未连接（离线档案，只读）"
                : running
                  ? "运行中 · 排队发送"
                  : commands !== undefined && commands.length > 0
                    ? "发消息…（/ 指令）"
                    : "发消息…"
            }
            commands={replaying ? undefined : commands}
            onOpenModelPicker={() => setPickerOpen(true)}
            modelName={modelChipLabel(groups, selection)}
          />
        )}
        </View>
        </View>}
        {/* Queue confirmations and saving progress float above the composer
            without moving the layout. */}
        <View
          pointerEvents="box-none"
          className="absolute left-0 right-0 items-center gap-2 px-6"
          style={{ bottom: footerHeight + 10 }}
        >
          <NoticeToast />
          <ArchiveProgressOverlay job={archiveJob} onCancel={() => actions.archiveCancel()} />
          <DownloadProgressOverlay />
        </View>
        </View>
      </KeyboardAvoider>
      <ChatHeader
        blurTarget={blurTarget}
        onLayout={(event) => setHeaderHeight(event.nativeEvent.layout.height)}
        title={replaying && archive.state.status === "ready" ? (archive.state.entry.title?.trim() || "离线档案") : (title?.trim() || "新会话")}
        subtitle={subtitle}
        subagentCount={subagents.length}
        subagentsRunning={subagents.some((agent) => agent.running)}
        running={running}
        connected={connected}
        onBack={() => {
          if (router.canGoBack()) router.back();
          else router.replace("/sessions");
        }}
        onPressSubagents={() => setSubagentsOpen(true)}
        onPressNodes={() => setNodesOpen(true)}
        trailing={
          <Menu>
            <MenuTrigger accessibilityLabel="更多选项">
              <View className="size-12 items-center justify-center rounded-full active:bg-surface">
                <MoreDots />
              </View>
            </MenuTrigger>
            <MenuContent align="end" width={240}>
              <MenuCheckboxItem checked={showTurns} onCheckedChange={changeShowTurns}>
                显示轮次分隔
              </MenuCheckboxItem>
              <MenuCheckboxItem checked={showProcess} onCheckedChange={changeShowProcess}>
                显示思考与工具细节
              </MenuCheckboxItem>
              <MenuCheckboxItem checked={showMessageUsage} onCheckedChange={setShowMessageUsage}>
                显示每条消息用量
              </MenuCheckboxItem>
              {/* 离线档案：下载 / 持续 / 停止 / 删除。草稿（还没有宿主会话）没有可存的东西。 */}
              {isDraft ? null : (
                <>
                  <MenuSeparator />
                  {archiveEntry !== undefined ? (
                    <MenuLabel>
                      {"离线档案 · " + formatDateTime(archiveEntry.savedAt) + " · " + archiveSummary(archiveEntry) + (archiveStale ? " · 有新内容" : "")}
                    </MenuLabel>
                  ) : null}
                  <MenuItem disabled={!connected} onSelect={() => downloadArchive("snapshot")}>
                    {archiveEntry !== undefined ? "下载新内容" : "下载对话（快照）"}
                  </MenuItem>
                  {archiveEntry !== undefined ? (
                    <MenuItem disabled={!connected} onSelect={redownloadArchive}>重新下载完整对话</MenuItem>
                  ) : null}
                  {archiveEntry?.mode === "follow" ? (
                    <MenuItem onSelect={() => void actions.archiveStopFollow(sessionId ?? "")}>停止持续下载</MenuItem>
                  ) : (
                    <MenuItem disabled={!connected} onSelect={() => downloadArchive("follow")}>
                      持续下载
                    </MenuItem>
                  )}
                  {archiveEntry !== undefined ? (
                    <MenuItem onSelect={deleteArchive}>删除已下载</MenuItem>
                  ) : null}
                </>
              )}
            </MenuContent>
          </Menu>
        }
      />
      <ModelPicker
        visible={pickerOpen}
        groups={groups}
        selected={selection}
        loading={models === undefined}
        teamEnabled={teamEnabled}
        onSelect={selectModel}
        onSelectReasoning={selectReasoning}
        onTeamChange={changeTeamMode}
        onClose={() => setPickerOpen(false)}
      />
      <UsageSheet visible={usageOpen} rows={usageRows} onClose={() => setUsageOpen(false)} />
      <SubagentSheet
        visible={subagentsOpen}
        agents={subagents}
        loading={sessionsLoading}
        error={sessionsError}
        onClose={() => setSubagentsOpen(false)}
        onRefresh={() => void actions.refreshSessions()}
        onOpen={(id) => {
          setSubagentsOpen(false);
          router.push({ pathname: '/session/[id]', params: { id } });
        }}
      />
      <NodePanel
        visible={nodesOpen}
        loadingAll={loadingAllNodes}
        nodes={nodes}
        onClose={() => setNodesOpen(false)}
        onSelect={jumpToNode}
      />
      <ErrorToast
        message={errorMessage}
        onDismiss={() => actions.clearError()}
      />
    </View></SessionFilesProvider></MessageActionsProvider>
  );
}
