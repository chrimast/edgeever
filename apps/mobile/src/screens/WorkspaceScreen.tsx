import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Directory, File } from "expo-file-system";
import { extractWeChatArchive } from "../../modules/edgeever-wechat-archive";
import {
  getSharedWeChatArchive,
  getWeChatArchiveErrorCode,
  getWeChatArchiveExtractionHint,
  saveMobileWeChatChat,
  WECHAT_ARCHIVE_STORAGE_HINT,
  WeChatImportCleanupError,
} from "../lib/mobile-wechat-import";
import { uploadMobileResource } from "../lib/mobile-resource-upload";
import type { MemoFilterMode, MemoSortMode } from "@edgeever/client/mobile";
import { ApiRequestError } from "@edgeever/client/mobile";
import { Vibration, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { Alert } from "../components/LocalizedText";
import { DEFAULT_MEMO_TITLE, type MemoDetail } from "@edgeever/shared/mobile-native";
import { rememberMobileNotebook } from "../lib/preferences";
import {
  localizeMissingNotebookName,
  toMobileSyncErrorSourceText,
  useMobileLocale,
} from "../lib/mobile-locale";
import { useSession } from "../lib/session";
import {
  clearMobileMemoUpdateQueueItem,
  getMobileSyncErrorMessage,
  isMobileSyncConflictError,
  markMobileMemoUpdateConflict,
  markMobileMemoUpdateError,
  queueMobileMemoUpdate,
  shouldQueueMobileMemoSaveError,
} from "../lib/sync-queue";
import {
  createMobileDataScope,
  resolveLocalMemo,
  upsertLocalMemo,
} from "../lib/local-mirror";
import { beginEditorStartup, markStartup } from "../lib/startup-performance";
import MobileWebClipCapture from "../components/MobileWebClipCapture";
import { NotebookDirectoryDrawer } from "../components/NotebookDirectoryDrawer";
import { MobileCreateChoiceModal, MobileTemplatePickerModal } from "../components/MobileTemplatePicker";
import { useMobileTheme } from "../lib/mobile-theme";
import { useMobileUpdateAvailable } from "../lib/mobile-update";
import type { MobileCreateMemoSeed } from "../lib/mobile-templates";
import {
  buildMobileWebClipDraft,
  buildMobileWebClipDraftFromRenderedPage,
  getSharedImages,
  getSharedWebUrl,
  isWeChatArticleUrl,
  type MobileRenderedWebPage,
  type MobileSharedImage,
  type MobileSharedPayload,
  type MobileWebClipDraft,
} from "../lib/mobile-web-clip";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { useMobileAutomaticSync } from "../hooks/useMobileAutomaticSync";
import { useMobileLocalMirrorSync } from "../hooks/useMobileLocalMirrorSync";
import { useMobileWorkspaceSelection } from "../hooks/useMobileWorkspaceSelection";
import { useNotebookDrawerAnimation } from "../hooks/useNotebookDrawerAnimation";
import {
  flattenNotebooks,
  isEnglishMobileLocale,
} from "./workspace-utils";
import {
  applyOptimisticMemoToCache,
  createOptimisticMemo,
  type MobileMemoUpdatePayload,
} from "./workspace-memo-cache";
import { refreshWorkspaceThemeStyles, styles } from "./workspace-styles";
import { NotesView } from "./WorkspaceNotesView";
import { SettingsView } from "./WorkspaceSettingsView";
import { MemoDetailModal } from "./WorkspaceMemoDetail";
import {
  MoveSelectionModal,
  TagPickerModal,
} from "./WorkspacePickers";
import { RevisionHistoryModal } from "./WorkspaceRevisionHistory";
import { CreateMemoModal } from "./WorkspaceEditors";
import { WorkspaceBottomNav, WorkspaceModalsAndSheets } from "./workspace/WorkspaceChromeModals";
import { useWorkspaceMutations } from "./workspace/useWorkspaceMutations";
import { useWorkspaceNavigationAndEditors, type RichEditingSession } from "./workspace/useWorkspaceNavigation";
import { ALL_NOTES_ID, useWorkspacePreferences } from "./workspace/useWorkspacePreferences";
import { useWorkspaceQueries } from "./workspace/useWorkspaceQueries";

const removeStagedWeChatFile = (entry: File | Directory) => {
  try {
    entry.delete();
  } catch {
    // Android may have already reclaimed the cache.
  }
};
type MobileView = "notes" | "settings";
type MemoView = "notebook" | "trash";

export const WorkspaceScreen = ({
  incomingShareError = null,
  incomingShareIsResolving = false,
  incomingSharePayloads = [],
  onIncomingShareHandled,
}: {
  incomingShareError?: Error | null;
  incomingShareIsResolving?: boolean;
  incomingSharePayloads?: MobileSharedPayload[];
  onIncomingShareHandled?: () => void;
}) => {
  const { resolvedTheme } = useMobileTheme();
  const { preference: localePreference, resolvedLocale, setPreference: setLocalePreference, translate } = useMobileLocale();
  const hasUpdate = useMobileUpdateAvailable();
  refreshWorkspaceThemeStyles(resolvedTheme);
  const { client, session, signOut } = useSession();
  const queryClient = useQueryClient();
  const safeAreaInsets = useSafeAreaInsets();
  const syncQueueScope = session?.baseUrl ?? "";
  const dataScope = createMobileDataScope(session?.baseUrl ?? "", session?.user?.id);
  const [activeView, setActiveView] = useState<MobileView>("notes");
  const [activeNotebookId, setActiveNotebookId] = useState<string>(ALL_NOTES_ID);
  const [memoView, setMemoView] = useState<MemoView>("notebook");
  const [memoFilterMode, setMemoFilterMode] = useState<MemoFilterMode>("all");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [memoSortMode, setMemoSortMode] = useState<MemoSortMode>("updated-desc");
  const [selectedMemoId, setSelectedMemoId] = useState<string | null>(null);
  const [imageShareFromList, setImageShareFromList] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [finishCreateForIncomingShare, setFinishCreateForIncomingShare] = useState(false);
  const [createSeed, setCreateSeed] = useState<MobileCreateMemoSeed | null>(null);
  const [createChoiceOpen, setCreateChoiceOpen] = useState(false);
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [incomingClipDraft, setIncomingClipDraft] = useState<MobileWebClipDraft | null>(null);
  const [incomingClipCaptureUrl, setIncomingClipCaptureUrl] = useState<string | null>(null);
  const [incomingShareImages, setIncomingShareImages] = useState<MobileSharedImage[]>([]);
  const [shareImportKind, setShareImportKind] = useState<"article" | "wechat" | null>(null);
  const [notesActionsOpen, setNotesActionsOpen] = useState(false);
  const notebookDrawer = useNotebookDrawerAnimation();
  const [tagFilterPickerOpen, setTagFilterPickerOpen] = useState(false);
  const [richEditingSession, setRichEditingSession] = useState<RichEditingSession | null>(null);
  const [revisionMemo, setRevisionMemo] = useState<MemoDetail | null>(null);
  const {
    clearSelection,
    enterSelectionMode,
    remapSelectedMemoId,
    restoreSelection,
    selectedMemoIds,
    selectionMode,
    selectionMoreOpen,
    selectionMoveOpen,
    selectSingleMemo,
    setSelectionMoreOpen,
    setSelectionMoveOpen,
    toggleSelectedMemo,
    toggleVisibleSelection,
  } = useMobileWorkspaceSelection();
  const processedShareUrlRef = useRef<string | null>(null);
  const incomingShareTaskRef = useRef<object | null>(null);
  useEffect(() => () => {
    incomingShareTaskRef.current = null;
  }, []);
  const onIncomingShareHandledRef = useRef(onIncomingShareHandled);
  onIncomingShareHandledRef.current = onIncomingShareHandled;
  const debouncedSearchText = useDebouncedValue(searchText.trim(), 250);
  const incomingShareUrl = useMemo(() => getSharedWebUrl(incomingSharePayloads), [incomingSharePayloads]);
  const sharedWeChatArchive = useMemo(() => getSharedWeChatArchive(incomingSharePayloads), [incomingSharePayloads]);
  const sharedImages = useMemo(() => getSharedImages(incomingSharePayloads), [incomingSharePayloads]);
  const handleMemoIdRemapped = useCallback((temporaryId: string, memo: MemoDetail) => {
    setSelectedMemoId((current) => (current === temporaryId ? memo.id : current));
    remapSelectedMemoId(temporaryId, memo.id);
  }, [remapSelectedMemoId]);
  const {
    refreshSyncQueueItems,
    runForcedSync,
    syncQueueItems,
  } = useMobileAutomaticSync({
    client,
    dataScope,
    onMemoIdRemapped: handleMemoIdRemapped,
    syncQueueScope,
  });
  const {
    isInitialNotebookRefreshPending,
    initialSyncError: initialMirrorSyncError,
    initialSyncProgress: initialMirrorSyncProgress,
    isInitialStatusPending: isInitialMirrorStatusPending,
    retryInitialSync,
  } = useMobileLocalMirrorSync({ client, dataScope });

  const [startupNotebookPendingState, setStartupNotebookPendingState] = useState(true);
  const [showDescendantNotesState, setShowDescendantNotesState] = useState<boolean | null>(null);

  const queries = useWorkspaceQueries({
    activeNotebookId,
    client,
    dataScope,
    debouncedSearchText,
    memoFilterMode,
    memoSortMode,
    memoView,
    queryClient,
    refreshSyncQueueItems,
    runForcedSync,
    selectedMemoId,
    selectedTag,
    showDescendantNotes: showDescendantNotesState,
    startupNotebookPending: startupNotebookPendingState,
  });
  const { notebooksQuery, notebooks, activeNotebook, memosQuery, searchQuery, memoDetailQuery, memos, searchResults, selectedMemo, isRefreshing, refresh } = queries;

  const preferences = useWorkspacePreferences({
    activeNotebook,
    activeNotebookId,
    dataScope,
    isInitialNotebookRefreshPending,
    localePreference,
    memoView,
    notebooks,
    notebooksQueryIsError: notebooksQuery.isError,
    notebooksQueryIsFetching: notebooksQuery.isFetching,
    notebooksQueryIsSuccess: notebooksQuery.isSuccess,
    selectedTag,
    setActiveNotebookId,
  });
  useEffect(() => {
    setStartupNotebookPendingState(preferences.startupNotebookPending);
  }, [preferences.startupNotebookPending]);
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (selectedMemoId) {
        setSelectedMemoId(null);
        return true;
      }
      if (notebookDrawer.handleHardwareBack()) {
        return true;
      }
      if (selectionMode) {
        clearSelection();
        return true;
      }
      if (searchText.trim()) {
        setSearchText("");
        return true;
      }
      if (activeView !== "notes") {
        setActiveView("notes");
        if (memoView === "trash") {
          setMemoView("notebook");
          setActiveNotebookId(ALL_NOTES_ID);
        }
        return true;
      }
      if (selectedTag) {
        setSelectedTag(null);
        setMemoFilterMode("all");
        return true;
      }
      if (memoView === "trash") {
        setMemoView("notebook");
        return true;
      }
      return false;
    });
    return () => subscription.remove();
  }, [activeView, clearSelection, memoView, notebookDrawer.handleHardwareBack, searchText, selectedMemoId, selectedTag, selectionMode]);

  const searchActive = searchText.trim().length > 0;
  const visibleMemos = searchActive ? searchResults : memos;
  const selectedMemoSyncItem = selectedMemo
    ? syncQueueItems.find((item) => item.memoId === selectedMemo.id) ?? null
    : null;
  const selectedMemoSyncStatus = selectedMemoSyncItem?.status ?? null;
  const selectedMemoSyncError = toMobileSyncErrorSourceText(selectedMemoSyncItem?.lastError ?? null);
  const selectedMemoIdList = Array.from(selectedMemoIds);
  const selectedMemos = visibleMemos.filter((memo) => selectedMemoIds.has(memo.id));
  const canToggleVisibleSelection = visibleMemos.length > 0;
  const allVisibleMemosSelected = canToggleVisibleSelection && visibleMemos.every((memo) => selectedMemoIds.has(memo.id));
  const nextSelectionPinValue = selectedMemos.some((memo) => !memo.isPinned);
  const defaultMemoNotebookId = notebooks.find(
    (notebook) => notebook.id === "nb_inbox" || notebook.slug === "inbox" || notebook.name === "等待分类",
  )?.id ?? "";
  const createMemoNotebookId =
    activeNotebookId !== ALL_NOTES_ID && notebooks.some((notebook) => notebook.id === activeNotebookId)
      ? activeNotebookId
      : defaultMemoNotebookId;
  const canCreateMemo = memoView !== "trash" && Boolean(createMemoNotebookId);

  const openCreateMemo = useCallback((seed: MobileCreateMemoSeed | null = null) => {
    beginEditorStartup();
    // Drop detail / selection so no other DomWebView stays mounted under the editor.
    // Multiple WebViews make Android IME attach to the wrong (often read-only) view.
    setSelectedMemoId(null);
    clearSelection();
    setIncomingClipDraft(null);
    setIncomingShareImages([]);
    setCreateSeed(seed);
    setCreateOpen(true);
  }, [clearSelection]);

  const openCreateFromTemplate = useCallback(() => {
    if (!canCreateMemo) {
      return;
    }
    setSelectedMemoId(null);
    setTemplatePickerOpen(true);
  }, [canCreateMemo]);

  const openIncomingClipDraft = useCallback((draft: MobileWebClipDraft) => {
    beginEditorStartup();
    setSelectedMemoId(null);
    setCreateSeed(null);
    setIncomingClipDraft(draft);
    setActiveView("notes");
    setMemoView("notebook");
    setCreateOpen(true);
  }, []);

  const finishIncomingShare = useCallback(() => {
    setIncomingClipCaptureUrl(null);
    setShareImportKind(null);
    onIncomingShareHandledRef.current?.();
  }, []);

  const handleRenderedClipCaptured = useCallback((page: MobileRenderedWebPage) => {
    if (!incomingClipCaptureUrl) return;
    openIncomingClipDraft(
      buildMobileWebClipDraftFromRenderedPage(incomingClipCaptureUrl, page, { locale: resolvedLocale }),
    );
    finishIncomingShare();
  }, [finishIncomingShare, incomingClipCaptureUrl, openIncomingClipDraft, resolvedLocale]);

  const handleRenderedClipFailed = useCallback((message: string) => {
    const sourceUrl = incomingClipCaptureUrl;
    if (!sourceUrl) return;
    setIncomingClipCaptureUrl(null);
    void buildMobileWebClipDraft(sourceUrl, { locale: resolvedLocale })
      .then((draft) => {
        openIncomingClipDraft(draft);
        Alert.alert(
          "正文剪藏失败",
          `${translate(message)} ${translate("已保留文章链接，你可以稍后重新分享重试。")}`,
        );
      })
      .finally(finishIncomingShare);
  }, [finishIncomingShare, incomingClipCaptureUrl, openIncomingClipDraft, resolvedLocale, translate]);

  useEffect(() => {
    if (incomingShareIsResolving || shareImportKind) {
      return;
    }

    const archiveErrorCode = incomingShareError && getWeChatArchiveErrorCode(incomingShareError);
    if (archiveErrorCode === "ERR_WECHAT_ARCHIVE_STORAGE" || archiveErrorCode === "ERR_WECHAT_ARCHIVE_COUNT") {
      if (processedShareUrlRef.current !== archiveErrorCode) {
        processedShareUrlRef.current = archiveErrorCode;
        Alert.alert("无法导入微信聊天记录", archiveErrorCode === "ERR_WECHAT_ARCHIVE_STORAGE"
          ? WECHAT_ARCHIVE_STORAGE_HINT
          : "请每次分享一份微信聊天记录压缩包。");
        onIncomingShareHandledRef.current?.();
      }
      return;
    }

    if (incomingShareError && incomingSharePayloads.length === 0) {
      if (processedShareUrlRef.current !== "invalid-share-resolution") {
        processedShareUrlRef.current = "invalid-share-resolution";
        Alert.alert(translate("无法读取分享内容"), translate("请重新分享后再试。"));
        onIncomingShareHandledRef.current?.();
      }
      return;
    }

    if (incomingShareError && sharedImages.some((image) => !image.uri.startsWith("file:"))) {
      if (processedShareUrlRef.current !== "invalid-binary-share") {
        processedShareUrlRef.current = "invalid-binary-share";
        Alert.alert(translate("无法读取分享图片"), translate("请重新分享后再试。"));
        onIncomingShareHandledRef.current?.();
      }
      return;
    }

    // A second external share must not replace props on the mounted create
    // editor: its document and upload target belong to the previous note.
    // Keep the new payload pending until that editor has saved and unmounted.
    const pendingShareKey = sharedWeChatArchive?.uri ?? (sharedImages.length > 0
      ? `images:${sharedImages.map((image) => image.uri).join("|")}`
      : incomingShareUrl);
    if (createOpen && pendingShareKey && processedShareUrlRef.current !== pendingShareKey && notebooks.length > 0) {
      setFinishCreateForIncomingShare(true);
      return;
    }

    if (sharedWeChatArchive) {
      const { uri, filename } = sharedWeChatArchive;
      if (processedShareUrlRef.current === uri || !client || !notebooksQuery.isSuccess) return;
      processedShareUrlRef.current = uri;
      // Own this staged file now. Clearing the native slot before any awaits
      // lets another incoming share wait without being cleared by this import.
      onIncomingShareHandledRef.current?.();
      const notebookId = createMemoNotebookId || notebooks[0]?.id;
      if (!notebookId) {
        removeStagedWeChatFile(new File(uri));
        Alert.alert("无法导入微信聊天记录", "请先在 EdgeEver 中创建一个笔记本。");
        return;
      }

      const task = {};
      incomingShareTaskRef.current = task;
      const isActive = () => incomingShareTaskRef.current === task;
      setShareImportKind("wechat");
      void (async () => {
        let cacheUri: string | undefined;
        try {
          const archive = await extractWeChatArchive(uri);
          cacheUri = archive.cacheUri;
          if (!isActive()) return;

          const memo = await saveMobileWeChatChat({
            client,
            notebookId,
            filename,
            transcript: archive.transcript,
            media: archive.media,
            upload: async (memoId, asset) => (await uploadMobileResource(client, memoId, asset)).resource.url,
          });

          await upsertLocalMemo(dataScope, memo).catch(() => undefined);
          if (!isActive()) return;

          queryClient.setQueryData(["mobile", "memo", "notebook", memo.id], { memo });
          void queryClient.invalidateQueries({ queryKey: ["mobile", "memos"] });
          void queryClient.invalidateQueries({ queryKey: ["mobile", "search"] });

          if (richEditingSession) {
            Alert.alert("微信聊天记录已保存");
          } else {
            setActiveView("notes");
            setActiveNotebookId(notebookId);
            setMemoView("notebook");
            setImageShareFromList(false);
            setSelectedMemoId(memo.id);
          }
        } catch (error) {
          if (isActive()) {
            Alert.alert(
              "无法导入微信聊天记录",
              error instanceof WeChatImportCleanupError
                ? "导入中断，可能留下了一条未完成的笔记。"
                : cacheUri
                  ? "请检查网络连接，然后从微信重新分享。"
                  : getWeChatArchiveExtractionHint(error),
            );
          }
        } finally {
          if (cacheUri) removeStagedWeChatFile(new Directory(cacheUri));
          removeStagedWeChatFile(new File(uri));
          if (isActive()) {
            incomingShareTaskRef.current = null;
            setShareImportKind(null);
          }
        }
      })();
      return;
    }

    if (sharedImages.length > 0) {
      const shareKey = `images:${sharedImages.map((image) => image.uri).join("|")}`;
      if (processedShareUrlRef.current === shareKey) {
        return;
      }
      if (notebooks.length === 0) {
        if (notebooksQuery.isSuccess) {
          processedShareUrlRef.current = shareKey;
          Alert.alert("无法保存图片", "请先在 EdgeEver 中创建一个笔记本。");
          onIncomingShareHandledRef.current?.();
        }
        return;
      }

      processedShareUrlRef.current = shareKey;
      beginEditorStartup();
      setSelectedMemoId(null);
      setIncomingClipDraft(null);
      setIncomingShareImages(sharedImages);
      setCreateSeed({
        contentMarkdown: "",
        tagsText: "",
        title: translate(sharedImages.length === 1 ? "分享的图片" : `分享的图片（${sharedImages.length} 张）`),
      });
      setActiveView("notes");
      setMemoView("notebook");
      setCreateOpen(true);
      onIncomingShareHandledRef.current?.();
      return;
    }

    const sourceUrl = incomingShareUrl;
    if (!sourceUrl) {
      if (incomingSharePayloads.length > 0 && processedShareUrlRef.current !== "invalid-share") {
        processedShareUrlRef.current = "invalid-share";
        Alert.alert(
          "无法读取分享内容",
          incomingShareError?.message || "分享内容里没有可识别的网页链接或图片。",
        );
        onIncomingShareHandledRef.current?.();
        return;
      }
      processedShareUrlRef.current = null;
      return;
    }
    if (processedShareUrlRef.current === sourceUrl) {
      return;
    }
    if (notebooks.length === 0) {
      if (notebooksQuery.isSuccess) {
        processedShareUrlRef.current = sourceUrl;
        Alert.alert("无法保存剪藏", "请先在 EdgeEver 中创建一个笔记本。");
        onIncomingShareHandledRef.current?.();
      }
      return;
    }

    // Payload resolution and notebook refreshes rerun this effect. They must not
    // cancel an accepted clip or skip its cleanup just because its URL is unchanged.
    const task = {};
    incomingShareTaskRef.current = task;
    const isActive = () => incomingShareTaskRef.current === task;
    processedShareUrlRef.current = sourceUrl;
    setShareImportKind("article");
    if (isWeChatArticleUrl(sourceUrl)) {
      setIncomingClipCaptureUrl(sourceUrl);
      return;
    }
    void buildMobileWebClipDraft(sourceUrl, { locale: resolvedLocale })
      .then((draft) => {
        if (!isActive()) {
          return;
        }
        openIncomingClipDraft(draft);
      })
      .catch(() => {
        if (isActive()) {
          Alert.alert("剪藏失败", "无法读取分享的网页，请稍后重试。");
        }
      })
      .finally(() => {
        if (isActive()) {
          incomingShareTaskRef.current = null;
          setShareImportKind(null);
          onIncomingShareHandledRef.current?.();
        }
      });
  }, [
    client,
    createMemoNotebookId,
    createOpen,
    dataScope,
    incomingShareError,
    incomingShareIsResolving,
    incomingSharePayloads.length,
    incomingShareUrl,
    notebooks,
    notebooksQuery.isSuccess,
    openIncomingClipDraft,
    queryClient,
    resolvedLocale,
    richEditingSession,
    shareImportKind,
    sharedImages,
    sharedWeChatArchive,
    translate,
  ]);

  useEffect(() => {
    clearSelection();
  }, [activeNotebookId, clearSelection, memoFilterMode, memoSortMode, memoView, selectedTag]);

  const localUpdateMemoMutation = useMutation({
    mutationFn: async ({ localOnly = false, memo, payload }: { localOnly?: boolean; memo: MemoDetail; payload: MobileMemoUpdatePayload }) => {
      const syncBaseMemo = await resolveLocalMemo(dataScope, memo.id) ?? memo;
      const optimisticMemo = createOptimisticMemo(syncBaseMemo, payload);
      const queuePayload = {
        memoId: syncBaseMemo.id,
        expectedRevision: syncBaseMemo.revision,
        expectedContentHash: syncBaseMemo.contentHash,
        title: optimisticMemo.title?.trim() || DEFAULT_MEMO_TITLE,
        contentMarkdown: optimisticMemo.contentMarkdown,
        notebookId: optimisticMemo.notebookId,
        tags: optimisticMemo.tags,
      };

      // Online-first in the foreground so common edits never sit in "待同步".
      // Background flushes pass `localOnly: true` to persist durably to SQLite
      // and the outbox first without risking process termination mid-HTTP.
      if (!localOnly && client && !syncBaseMemo.id.startsWith("local:")) {
        try {
          const editSessionResponse = payload.contentMarkdown !== undefined
            ? await client.createMemoEditSession(syncBaseMemo.id)
            : null;

          if (
            editSessionResponse
            && (
              editSessionResponse.editSession.baseRevision !== syncBaseMemo.revision
              || editSessionResponse.editSession.baseContentHash !== syncBaseMemo.contentHash
            )
          ) {
            throw new ApiRequestError("Note changed before the offline draft could sync.", 409, "revision_conflict");
          }

          const response = await client.updateMemo(syncBaseMemo.id, {
            expectedRevision: syncBaseMemo.revision,
            ...(editSessionResponse
              ? {
                  expectedContentHash: syncBaseMemo.contentHash,
                  editSessionId: editSessionResponse.editSession.id,
                }
              : {}),
            ...payload,
          });

          await clearMobileMemoUpdateQueueItem(syncQueueScope, syncBaseMemo.id);
          await refreshSyncQueueItems();
          return response.memo;
        } catch (error) {
          const message = getMobileSyncErrorMessage(error);

          if (isMobileSyncConflictError(error)) {
            await upsertLocalMemo(dataScope, optimisticMemo);
            await queueMobileMemoUpdate(syncQueueScope, queuePayload);
            await markMobileMemoUpdateConflict(syncQueueScope, syncBaseMemo.id, message);
            await refreshSyncQueueItems();
            return optimisticMemo;
          }

          await upsertLocalMemo(dataScope, optimisticMemo);
          await queueMobileMemoUpdate(syncQueueScope, queuePayload);
          if (!shouldQueueMobileMemoSaveError(error)) {
            await markMobileMemoUpdateError(syncQueueScope, syncBaseMemo.id, message);
          }
          await refreshSyncQueueItems();
          // Durable local save succeeded; outbox will retry. Do not fail the editor.
          return optimisticMemo;
        }
      }

      await upsertLocalMemo(dataScope, optimisticMemo);
      await queueMobileMemoUpdate(syncQueueScope, queuePayload);
      await refreshSyncQueueItems();
      return optimisticMemo;
    },
    onSuccess: async (memo, variables) => {
      await upsertLocalMemo(dataScope, memo);
      applyOptimisticMemoToCache(queryClient, variables.memo, memo);
      void runForcedSync();
    },
  });

  const nav = useWorkspaceNavigationAndEditors({
    activeView,
    autoSelectedDemoNotebookRef: preferences.autoSelectedDemoNotebookRef,
    clearSelection,
    client,
    dataScope,
    localUpdateMemoMutateAsync: localUpdateMemoMutation.mutateAsync,
    memoView,
    notebookDrawerHandleHardwareBack: notebookDrawer.handleHardwareBack,
    resolvedLocale,
    richEditingSession,
    searchText,
    selectedMemo,
    selectedMemoId,
    selectedTag,
    selectionMode,
    setActiveNotebookId,
    setActiveView,
    setImageShareFromList,
    setMemoFilterMode,
    setMemoView,
    setRichEditingSession,
    setSearchText,
    setSelectedMemoId,
    setSelectedTag,
    setStartupNotebookPending: preferences.setStartupNotebookPending,
    toggleSelectedMemo,
  });

  const mutations = useWorkspaceMutations({
    clearSelection,
    client,
    dataScope,
    memoView,
    queryClient,
    refreshSyncQueueItems,
    resolvedLocale,
    restoreSelection,
    selectedMemoId,
    selectedMemoIdList,
    selectedMemoIds,
    selectionMode,
    sessionBaseUrl: session?.baseUrl,
    setMemoView,
    setRevisionMemo,
    setRichEditingSessionNull: () => setRichEditingSession(null),
    setSelectedMemoId,
    syncQueueScope,
  });

  // Full-tree create — never stack a second DomWebView inside an RN Modal over
  // list/detail WebViews; that breaks Android soft-input attachment.
  // Existing-note edits stay on the detail viewer and switch it in place.
  if (createOpen) {
    return (
      <CreateMemoModal
        baseUrl={session?.baseUrl ?? ""}
        client={client}
        dataScope={dataScope}
        defaultNotebookId={createMemoNotebookId}
        finishForIncomingShare={finishCreateForIncomingShare}
        imageCompressionEnabled={preferences.imageCompressionEnabled}
        initialDraft={incomingClipDraft ?? createSeed}
        initialSharedImages={incomingShareImages}
        notebooks={notebooks}
        onCreated={() => {
          setFinishCreateForIncomingShare(false);
          setCreateOpen(false);
          setIncomingClipDraft(null);
          setIncomingShareImages([]);
          setCreateSeed(null);
          setActiveView("notes");
          setMemoView("notebook");
          setSelectedMemoId(null);
        }}
        onDismiss={() => {
          setFinishCreateForIncomingShare(false);
          setCreateOpen(false);
          setIncomingClipDraft(null);
          setIncomingShareImages([]);
          setCreateSeed(null);
        }}
        onQueued={runForcedSync}
        syncQueueScope={syncQueueScope}
        updateMutation={localUpdateMemoMutation}
      />
    );
  }

  return (
    <View style={{ flex: 1 }}>
    <SafeAreaView edges={["top", "left", "right"]} style={styles.safeArea}>

        {activeView === "settings" ? (
          <SettingsView
            currentUser={session?.user ?? null}
            onClose={nav.closeSettings}
            localePreference={localePreference}
            onLocalePreferenceChange={setLocalePreference}
            imageCompressionEnabled={preferences.imageCompressionEnabled}
            onImageCompressionChange={preferences.handleImageCompressionChange}
            showDescendantNotes={preferences.showDescendantNotes ?? true}
            showDescendantNotesSaveFailed={preferences.showDescendantNotesSaveFailed}
            onShowDescendantNotesChange={(enabled) => void preferences.handleShowDescendantNotesChange(enabled)}
            tapBodyToEditEnabled={preferences.tapBodyToEditEnabled}
            onTapBodyToEditChange={preferences.handleTapBodyToEditChange}
            startupNotebook={{
              preference: preferences.startupNotebookPreference,
              notebooks: notebooksQuery.data?.notebooks,
              onChange: (preference) => void preferences.updateStartupNotebookPreference(preference),
              saveFailed: preferences.startupNotebookSaveFailed,
              saving: preferences.startupNotebookSaving,
            }}
            onSignOut={signOut}
          />
        ) : null}

        <MemoDetailModal
          editingSession={richEditingSession}
          imageCompressionEnabled={preferences.imageCompressionEnabled}
          imageShareFromList={imageShareFromList}
          initialSearchQuery={selectedMemoId ? searchText.trim() : ""}
          isDeleting={mutations.deleteMemoMutation.isPending}
          isLoading={memoDetailQuery.isLoading}
          isRestoring={mutations.restoreMemoMutation.isPending}
          isSaving={mutations.updateMemoMutation.isPending || localUpdateMemoMutation.isPending}
          isSharing={mutations.shareMemoMutation.isPending}
          memo={selectedMemo}
          notebookName={notebooks.find((notebook) => notebook.id === selectedMemo?.notebookId)?.name ?? localizeMissingNotebookName(resolvedLocale)}
          notebooks={notebooks}
          onClose={nav.closeDetail}
          onCloseEditor={nav.closeRichEditor}
          onDelete={mutations.handleDeleteMemo}
          onDeleteResource={nav.handleDeleteResource}
          onRichEdit={nav.openRichEditor}
          onOpenRevisions={setRevisionMemo}
          onRenameResource={nav.handleRenameResource}
          onAdoptCloudVersion={(memo) => void mutations.handleAdoptCloudVersion(memo)}
          onApplyAiDraft={nav.applyAiDraftToMemo}
          onCopyLocalDraft={(memo) => void mutations.handleCopyConflictDraft(memo)}
          onResolveSyncConflict={mutations.handleMemoSyncConflict}
          onRetrySync={() => {
            void runForcedSync();
          }}
          onRestore={(memo) => mutations.restoreMemoMutation.mutate(memo)}
          onShare={(memo) => mutations.shareMemoMutation.mutate(memo)}
          syncError={selectedMemoSyncError}
          syncStatus={selectedMemoSyncStatus}
          tapBodyToEditEnabled={preferences.tapBodyToEditEnabled}
          updateMutation={localUpdateMemoMutation}
          visible={Boolean(selectedMemoId)}
        />

        <WorkspaceModalsAndSheets
          activeNotebook={activeNotebook}
          activeNotebookId={activeNotebookId}
          activeView={activeView}
          allVisibleMemosSelected={allVisibleMemosSelected}
          canCreateMemo={canCreateMemo}
          canToggleVisibleSelection={canToggleVisibleSelection}
          clearSelection={clearSelection}
          client={client}
          createChoiceOpen={createChoiceOpen}
          dataScope={dataScope}
          enterSelectionMode={enterSelectionMode}
          handleDeleteSelection={mutations.handleDeleteSelection}
          handleMemoListDensityChange={preferences.handleMemoListDensityChange}
          handleRenderedClipCaptured={handleRenderedClipCaptured}
          handleRenderedClipFailed={handleRenderedClipFailed}
          handleRestoreRevision={mutations.handleRestoreRevision}
          incomingClipCaptureUrl={incomingClipCaptureUrl}
          isMovingMemos={mutations.moveMemosMutation.isPending}
          isPinningMemos={mutations.pinMemosMutation.isPending}
          isSelectionActionBusy={mutations.deleteMemosMutation.isPending || mutations.moveMemosMutation.isPending || mutations.pinMemosMutation.isPending}
          isSharingMemo={mutations.shareMemoMutation.isPending}
          listDescription={`${searchActive ? searchQuery.data?.pages[0]?.totalCount ?? searchResults.length : memosQuery.data?.pages[0]?.totalCount ?? memos.length} 条笔记`}
          memoListDensity={preferences.memoListDensity}
          memoSortMode={memoSortMode}
          memoView={memoView}
          nextSelectionPinValue={nextSelectionPinValue}
          notebooks={notebooks}
          notesActionsOpen={notesActionsOpen}
          onCloseCreateChoice={() => setCreateChoiceOpen(false)}
          onCloseNotesActions={() => setNotesActionsOpen(false)}
          onCloseRevision={() => setRevisionMemo(null)}
          onCloseSelectionMore={() => setSelectionMoreOpen(false)}
          onCloseSelectionMove={() => setSelectionMoveOpen(false)}
          onCloseTagFilter={() => setTagFilterPickerOpen(false)}
          onCloseTemplatePicker={() => setTemplatePickerOpen(false)}
          onCreateBlank={() => openCreateMemo()}
          onCreateFromTemplate={openCreateFromTemplate}
          onCreateWithSeed={(seed) => openCreateMemo(seed)}
          onMoveSelection={(notebookId) => mutations.moveMemosMutation.mutate({ memoIds: selectedMemoIdList, notebookId })}
          onOpenSelectionMore={() => setSelectionMoreOpen(true)}
          onOpenSelectionMove={() => setSelectionMoveOpen(true)}
          onOpenTagFilter={() => setTagFilterPickerOpen(true)}
          onOpenNotebookPicker={notebookDrawer.openDrawer}
          canSwipeOpenNotebookDrawer={memoView === "notebook" && !selectedTag && !selectionMode && !notebookDrawer.drawerOpen}
          onNotebookDrawerDragStart={notebookDrawer.handleOpenDragStart}
          onNotebookDrawerDragUpdate={notebookDrawer.handleOpenDragUpdate}
          onNotebookDrawerDragEnd={notebookDrawer.handleOpenDragEnd}
          onMemoPress={handleMemoPress}
          onMemoLongPress={(memo) => {
            Vibration.vibrate(8);
            selectSingleMemo(memo.id);
          }}
          onLoadMore={() => {
            const query = searchActive ? searchQuery : memosQuery;
            if (query.hasNextPage && !query.isFetchingNextPage) {
              void query.fetchNextPage();
            }
          }}
          onRefresh={refresh}
          onSearchTextChange={(value) => {
            setSearchText(value);
            clearSelection();
            setTagFilterPickerOpen(false);
          }}
          onShareMemo={(memo) => mutations.shareMemoMutation.mutate(memo)}
          onShareMemoImage={(memo) => {
            clearSelection();
            setImageShareFromList(true);
            setSelectedMemoId(memo.id);
          }}
          onSortModeChange={setMemoSortMode}
          revisionMemo={revisionMemo}
          safeAreaBottom={safeAreaInsets.bottom}
          selectedMemoIds={selectedMemoIds}
          selectedMemos={selectedMemos}
          selectedTag={selectedTag}
          selectionMode={selectionMode}
          selectionMoreOpen={selectionMoreOpen}
          selectionMoveOpen={selectionMoveOpen}
          shareImportKind={shareImportKind}
          tagFilterPickerOpen={tagFilterPickerOpen}
          templatePickerOpen={templatePickerOpen}
          toggleVisibleSelection={toggleVisibleSelection}
          visibleMemos={visibleMemos}
        />

        {!selectionMode ? (
          <WorkspaceBottomNav
            activeView={activeView}
            canCreateMemo={canCreateMemo}
            hasUpdate={hasUpdate}
            onOpenCreateChoice={() => setCreateChoiceOpen(true)}
            onOpenCreateMemo={() => openCreateMemo()}
            onOpenSettings={nav.openSettings}
            onShowAllNotes={nav.showAllNotes}
            safeAreaBottom={safeAreaInsets.bottom}
          />
        ) : null}
      </SafeAreaView>

      <MemoDetailModal
        editingSession={richEditingSession}
        imageCompressionEnabled={imageCompressionEnabled}
        imageShareFromList={imageShareFromList}
        initialSearchQuery={selectedMemoId ? searchText.trim() : ""}
        isDeleting={deleteMemoMutation.isPending}
        isLoading={memoDetailQuery.isLoading}
        isRestoring={restoreMemoMutation.isPending}
        isSaving={updateMemoMutation.isPending || localUpdateMemoMutation.isPending}
        isSharing={shareMemoMutation.isPending}
        memo={selectedMemo}
        notebookName={notebooks.find((notebook) => notebook.id === selectedMemo?.notebookId)?.name ?? localizeMissingNotebookName(resolvedLocale)}
        notebooks={notebooks}
        onClose={closeDetail}
        onCloseEditor={closeRichEditor}
        onDelete={handleDeleteMemo}
        onDeleteResource={handleDeleteResource}
        onRichEdit={openRichEditor}
        onOpenRevisions={setRevisionMemo}
        onRenameResource={handleRenameResource}
        onAdoptCloudVersion={(memo) => void handleAdoptCloudVersion(memo)}
        onApplyAiDraft={applyAiDraftToMemo}
        onCopyLocalDraft={(memo) => void handleCopyConflictDraft(memo)}
        onResolveSyncConflict={handleMemoSyncConflict}
        onRetrySync={() => {
          void runForcedSync();
        }}
        onRestore={(memo) => restoreMemoMutation.mutate(memo)}
        onShare={(memo) => shareMemoMutation.mutate(memo)}
        syncError={selectedMemoSyncError}
        syncStatus={selectedMemoSyncStatus}
        tapBodyToEditEnabled={tapBodyToEditEnabled}
        updateMutation={localUpdateMemoMutation}
        visible={Boolean(selectedMemoId)}
      />

      {tagFilterPickerOpen ? <TagPickerModal
        allowCreate={false}
        dataScope={dataScope}
        description="选择一个标签，只查看带有该标签的笔记"
        maxSelections={1}
        onChange={(tags) => {
          setSelectedTag(tags[0] ?? null);
          setMemoFilterMode("all");
          setMemoView("notebook");
          setActiveNotebookId(ALL_NOTES_ID);
          setSearchText("");
          clearSelection();
          setTagFilterPickerOpen(false);
        }}
        onClose={() => setTagFilterPickerOpen(false)}
        selectedTags={selectedTag ? [selectedTag] : []}
        title="按标签筛选"
        visible
      /> : null}

      {revisionMemo ? <RevisionHistoryModal
        memo={revisionMemo}
        onClose={() => setRevisionMemo(null)}
        onRestored={async (memo) => {
          const queuedItems = (await listMobileSyncQueueItems(syncQueueScope))
            .filter((item) => item.memoId === memo.id);
          await Promise.all([
            ...queuedItems.map((item) => deleteMobileSyncQueueItem(syncQueueScope, item.id)),
            clearMobileMemoDraft(memo.id),
            upsertLocalMemo(dataScope, memo),
          ]);
          queryClient.setQueryData(["mobile", "memo", "notebook", memo.id], { memo });
          queryClient.setQueryData(["mobile", "memo", "trash", memo.id], { memo });
          await refreshSyncQueueItems();
          setRevisionMemo(null);
          setSelectedMemoId(memo.id);
        }}
      /> : null}

      <MobileCreateChoiceModal
        bottomOffset={58 + safeAreaInsets.bottom}
        canCreate={canCreateMemo}
        onBlank={() => openCreateMemo()}
        onClose={() => setCreateChoiceOpen(false)}
        onTemplate={openCreateFromTemplate}
        visible={createChoiceOpen}
      />

      <MobileTemplatePickerModal
        bottomOffset={58 + safeAreaInsets.bottom}
        client={client}
        onClose={() => setTemplatePickerOpen(false)}
        onSelect={(seed) => openCreateMemo(seed)}
        visible={templatePickerOpen}
      />

      <Modal animationType="fade" statusBarTranslucent transparent visible={shareImportKind !== null}>
        <View style={styles.shareImportBackdrop}>
          <View style={styles.shareImportCard}>
            <ActivityIndicator color="#059669" size="large" />
            <Text style={styles.shareImportTitle}>
              {shareImportKind === "wechat" ? "正在导入微信聊天记录" : "正在剪藏文章"}
            </Text>
            <Text style={styles.shareImportDescription}>
              {shareImportKind === "wechat" ? "正在保存消息和附件…" : "正在提取标题、正文和图片链接…"}
            </Text>
          </View>
          {incomingClipCaptureUrl ? (
            <MobileWebClipCapture
              onCaptured={handleRenderedClipCaptured}
              onFailed={handleRenderedClipFailed}
              url={incomingClipCaptureUrl}
            />
          ) : null}
        </View>
      </Modal>

      {selectionMoveOpen ? <MoveSelectionModal
        bottomOffset={58 + safeAreaInsets.bottom}
        isMoving={moveMemosMutation.isPending}
        notebooks={notebooks}
        onClose={() => setSelectionMoveOpen(false)}
        onMove={(notebookId) => moveMemosMutation.mutate({ memoIds: selectedMemoIdList, notebookId })}
        selectedCount={selectedMemoIds.size}
        selectedNotebookId={activeNotebookId === ALL_NOTES_ID ? flattenNotebooks(notebooks)[0]?.notebook.id ?? "" : activeNotebookId}
        visible
      /> : null}

      {notesActionsOpen ? <NotesActionsModal
        bottomOffset={52 + safeAreaInsets.bottom}
        canEnterSelection={visibleMemos.length > 0}
        memoListDensity={memoListDensity}
        memoSortMode={memoSortMode}
        listDescription={`${searchActive ? searchQuery.data?.pages[0]?.totalCount ?? searchResults.length : memosQuery.data?.pages[0]?.totalCount ?? memos.length} 条笔记`}
        listTitle={memoView === "trash" ? "回收站" : selectedTag ? `#${selectedTag}` : activeNotebook?.name ?? "全部笔记"}
        onClose={() => setNotesActionsOpen(false)}
        onEnterSelection={() => {
          setNotesActionsOpen(false);
          enterSelectionMode();
        }}
        onMemoListDensityChange={handleMemoListDensityChange}
        onOpenTagFilter={() => {
          setNotesActionsOpen(false);
          setTagFilterPickerOpen(true);
        }}
        onSortModeChange={setMemoSortMode}
        selectionMode={selectionMode}
        visible
      /> : null}

      {selectionMoreOpen ? <SelectionMoreModal
        bottomOffset={58 + safeAreaInsets.bottom}
        canPin={memoView !== "trash" && selectedMemoIds.size > 0 && !pinMemosMutation.isPending}
        canShare={memoView !== "trash" && selectedMemoIds.size === 1 && selectedMemos.length === 1 && !selectedMemos[0]?.isDeleted && !shareMemoMutation.isPending}
        canToggleVisibleSelection={canToggleVisibleSelection}
        onClear={clearSelection}
        onClose={() => setSelectionMoreOpen(false)}
        onPin={() => {
          setSelectionMoreOpen(false);
          pinMemosMutation.mutate({ memoIds: selectedMemoIdList, isPinned: nextSelectionPinValue });
        }}
        onShare={() => {
          const memo = selectedMemos[0];
          if (!memo) return;
          setSelectionMoreOpen(false);
          shareMemoMutation.mutate(memo);
        }}
        onShareImage={() => {
          const memo = selectedMemos[0];
          if (!memo) return;
          setSelectionMoreOpen(false);
          clearSelection();
          setImageShareFromList(true);
          setSelectedMemoId(memo.id);
        }}
        onToggleVisibleSelection={() => {
          setSelectionMoreOpen(false);
          toggleVisibleSelection(visibleMemos.map((memo) => memo.id));
        }}
        pinLabel={nextSelectionPinValue ? "置顶" : "取消置顶"}
        selectedCount={selectedMemoIds.size}
        selectionToggleLabel={allVisibleMemosSelected ? "全不选当前列表" : "全选当前列表"}
        visible
      /> : null}

      {activeView === "notes" && selectionMode ? (
        <SelectionActionBar
          bottomInset={safeAreaInsets.bottom}
          canMove={memoView !== "trash" && selectedMemoIds.size > 0}
          isBusy={deleteMemosMutation.isPending || moveMemosMutation.isPending || pinMemosMutation.isPending}
          isTrashView={memoView === "trash"}
          onDelete={handleDeleteSelection}
          onMore={() => setSelectionMoreOpen(true)}
          onMove={() => setSelectionMoveOpen(true)}
          selectedCount={selectedMemoIds.size}
        />
      ) : null}

      {!selectionMode ? (
        <View
          style={[styles.bottomNav, { height: MOBILE_UI_METRICS.bottomNavigationHeight + safeAreaInsets.bottom, paddingBottom: safeAreaInsets.bottom }]}
        >
        <BottomNavItem
          active={activeView === "notes"}
          icon={<Home color={activeView === "notes" ? styles.bottomNavIconActive.color : styles.bottomNavText.color} size={20} />}
          label="首页"
          onPress={showAllNotes}
        />
        <Pressable
          accessibilityLabel="新建笔记"
          accessibilityRole="button"
          disabled={!canCreateMemo}
          onLongPress={() => {
            if (!canCreateMemo) {
              return;
            }
            Vibration.vibrate(8);
            setCreateChoiceOpen(true);
          }}
          onPress={() => openCreateMemo()}
          style={[styles.bottomCreateButton, !canCreateMemo && styles.bottomCreateButtonDisabled]}
        >
          <Plus color={canCreateMemo ? "#ffffff" : "#e2e8f0"} size={28} />
        </Pressable>
        <BottomNavItem
          active={activeView === "settings"}
          badge={hasUpdate}
          icon={<UserRound color={activeView === "settings" ? styles.bottomNavIconActive.color : styles.bottomNavText.color} size={20} />}
          label="我的"
          onPress={openSettings}
        />
        </View>
      ) : null}
    </SafeAreaView>

    <NotebookDirectoryDrawer
      activeNotebookId={activeNotebookId}
      drawerWidth={notebookDrawer.drawerWidth}
      isOpen={notebookDrawer.drawerOpen}
      notebooks={notebooks}
      onCancelDrag={notebookDrawer.cancelCloseDrag}
      onClose={notebookDrawer.closeDrawer}
      onCreate={async (name, parentId, appearance) => {
        if (!client) {
          throw new Error("连接尚未就绪");
        }
        const created = await client.createNotebook({ name, parentId });
        let notebook = created.notebook;
        if (appearance && (appearance.icon !== undefined || appearance.color !== undefined)) {
          const updated = await client.updateNotebook(notebook.id, {
            icon: appearance.icon ?? null,
            color: appearance.color ?? null,
          });
          notebook = updated.notebook;
        }
        queryClient.setQueryData<{ notebooks: Notebook[] }>(["mobile", "notebooks"], (current) => ({
          notebooks: [...(current?.notebooks ?? []).filter((item) => item.id !== notebook.id), notebook],
        }));
        try {
          await upsertLocalNotebook(dataScope, notebook);
          void queryClient.invalidateQueries({ queryKey: ["mobile", "notebooks"] });
        } catch {
          Alert.alert("笔记本已创建", "本机缓存更新失败，正在重新同步。", [{ text: "好的" }]);
          void syncMobileLocalMirror(client, dataScope)
            .then(() => queryClient.invalidateQueries({ queryKey: ["mobile", "notebooks"] }))
            .catch(() => undefined);
        }
        return notebook.id;
      }}
      onRegisterBackHandler={notebookDrawer.registerBackHandler}
      onSelect={(notebookId) => {
        setStartupNotebookPending(false);
        if (notebookId === ALL_NOTES_ID) {
          autoSelectedDemoNotebookRef.current = true;
          if (memoView === "notebook") void rememberMobileNotebook(dataScope, null);
        }
        setSelectedTag(null);
        setActiveNotebookId(notebookId);
        notebookDrawer.closeDrawer();
      }}
      onUpdateAppearance={async (notebookId, appearance) => {
        if (!client) {
          throw new Error("连接尚未就绪");
        }
        const { notebook } = await client.updateNotebook(notebookId, {
          icon: appearance.icon,
          color: appearance.color,
        });
        queryClient.setQueryData<{ notebooks: Notebook[] }>(["mobile", "notebooks"], (current) => ({
          notebooks: (current?.notebooks ?? []).map((item) => (item.id === notebook.id ? notebook : item)),
        }));
        try {
          await upsertLocalNotebook(dataScope, notebook);
          void queryClient.invalidateQueries({ queryKey: ["mobile", "notebooks"] });
        } catch {
          Alert.alert("更新外观失败，请重试", "更新笔记本外观失败，本地缓存尚未保存。", [{ text: "好的" }]);
          void syncMobileLocalMirror(client, dataScope)
            .then(() => queryClient.invalidateQueries({ queryKey: ["mobile", "notebooks"] }))
            .catch(() => undefined);
        }
      }}
      translateX={notebookDrawer.translateX}
      visible={notebookDrawer.drawerVisible}
    />
    </View>
  );
};
