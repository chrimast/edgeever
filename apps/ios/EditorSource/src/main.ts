import "./styles.css";
import "katex/dist/katex.min.css";
import { Graph } from "@antv/x6";
import { Editor } from "@tiptap/core";
import Placeholder from "@tiptap/extension-placeholder";
import CodeBlock from "@tiptap/extension-code-block";
import {
  createEdgeEverDocumentExtensions,
  createNativeUnsupportedContentExtensions,
  DETAILS_EDITOR_CSS,
  MIND_MAP_CONNECTOR_NAME,
  mindMapConnector,
  docToMarkdown,
  isAttachmentMoreControlTap,
  isNativeVideoAttachment,
  NativeAttachmentMetadata,
  prepareNativeEditorContent,
  parseDiagramDocument,
  stripDiagramDocumentMarker,
  resolveNativeAttachmentContent,
  restoreNativeEditorContent,
  wrapDetailsContentHtml,
  type TiptapDoc,
} from "@edgeever/shared";
import {
  MOBILE_EDITOR_TOOLBAR_ACTIONS,
  clearMobileEditorUndoHistory,
  executeMobileBlockAction,
  filterMobileSlashCommands,
  getMobileEditorCopy,
  getMobileEditorToolbarActionLabel,
  getMobileSlashTrigger,
  resolveEditorFocusPosition,
  type MobileEditorLocale,
  type MobileEditorToolbarActionId,
  type MobileSlashCommandId,
  type MobileSlashTrigger,
  type MobileViewerBodyFocusTarget,
} from "@edgeever/shared/mobile-editor";
import { createEdgeEverMathematics } from "@edgeever/shared/mathematics";
import {
  createImageInsertTransaction,
  groupUploadedImages,
  NATIVE_IMAGE_GALLERY_CSS,
} from "@edgeever/shared/native-image-gallery";
import { installPhoneImageFillStyle, NEW_IMAGE_WIDTH_PERCENT } from "@edgeever/shared/image-display";
import { createIosImageGallery } from "./document-nodes";
import {
  postBridgeMessage as post,
  type EdgeEverEditorAPI,
} from "./bridge-types";
import { createResourceLoader, decorateAttachmentLinks } from "./resource-helpers";
import { createViewerDiagramController, renderMermaidBlocks } from "./diagram-and-mermaid";
import { createEdgeEverImageExtension } from "./image-node";
import {
  getAiSelectionContext,
  getEditorSearchMatches,
  parseAiSelectionReplacement,
  serializeEditorMarkdown,
} from "./ai-selection";
import { exportNoteImage } from "./note-image-export";
import { createOutlineAndScrollController } from "./outline-and-scroll";
import {
  createResourceInteractionHandlers,
  installViewerTapToEdit,
} from "./viewer-gestures";

export type { EdgeEverEditorAPI } from "./bridge-types";

const galleryStyle = document.createElement("style");
galleryStyle.textContent = NATIVE_IMAGE_GALLERY_CSS;
document.head.append(galleryStyle);
installPhoneImageFillStyle();

const detailsStyle = document.createElement("style");
detailsStyle.textContent = DETAILS_EDITOR_CSS;
document.head.append(detailsStyle);

Graph.registerConnector(MIND_MAP_CONNECTOR_NAME, mindMapConnector, true);

type OutlineItem = {
  level: number;
  pos: number;
  text: string;
};

type BridgeMessage =
  | { type: "ready"; startupMs: number }
  | { type: "change"; contentMarkdown: string; contentJson: string }
  | { type: "loadResource"; requestId: string; source: string }
  | { type: "resourcePress"; targetJson: string }
  | { type: "videoPreview"; targetJson: string }
  | { type: "imagePreview"; source: string; alt: string }
  | { type: "doubleTap"; pos?: number; textOffset?: number; viewportOffsetY?: number; scrollTop?: number }
  | { type: "tapEdit"; pos: number; textOffset: number; viewportOffsetY?: number; scrollTop?: number }
  | { type: "pickImage" }
  | { type: "searchResult"; count: number; index: number }
  | { type: "outline"; items: OutlineItem[]; activePos: number | null }
  | { type: "readerScroll"; collapsed: boolean }
  | { type: "imageExportFontStatus"; requestId: string; status: "loading" | "fallback" | "ready" }
  | { type: "imageExportFontsReady"; requestId: string }
  | { type: "imageExportChunk"; requestId: string; chunk: string }
  | {
      type: "imageExportComplete";
      fontFallback: boolean;
      requestId: string;
      filename: string;
      mimeType: string;
      width: number;
      height: number;
      totalImages: number;
      failedImages: number;
    }
  | { type: "imageExportError"; requestId: string; message: string }
  | { type: "activeFlags"; flags: number }
  | { type: "log"; message: string }
  | { type: "error"; message: string };

/** Match shared `getResourceIdFromUrl` — never return bare `blob`. */
function getResourceIdFromHref(href: string): string | null {
  try {
    const parsed = new URL(href, "http://edgeever.local");
    const match = parsed.pathname.match(/^\/api\/v1\/resources\/([^/]+)(?:\/blob)?\/?$/);
    if (match?.[1]) return decodeURIComponent(match[1]);
  } catch {
    /* ignore */
  }
  const loose = href.match(/\/api\/v1\/resources\/([^/?#]+)/);
  if (loose?.[1] && loose[1] !== "blob") return decodeURIComponent(loose[1]);
  return null;
}

function normalizeResourceHref(href: string, resourceId: string): string {
  if (/\/blob(?:$|[?#])/.test(href) || href.includes(`/resources/${resourceId}/blob`)) return href;
  if (href.startsWith("/api/v1/resources/") || href.includes("/api/v1/resources/")) {
    return `/api/v1/resources/${encodeURIComponent(resourceId)}/blob`;
  }
  return href;
}

function buildImageTargetJson(src: string, filename: string): string | null {
  const resourceId = getResourceIdFromHref(src);
  if (!resourceId) return null;
  return JSON.stringify({
    kind: "image",
    href: normalizeResourceHref(src, resourceId),
    filename: filename.trim() || `image-${resourceId}`,
    resourceId,
  });
}

function buildAttachmentTargetJson(href: string, label: string, mimeType?: string): string | null {
  const resourceId = getResourceIdFromHref(href);
  if (!resourceId) return null;
  const filename =
    label.replace(/^\s*(?:附件[：:]|Attachment:)\s*/i, "").trim() || resourceId;
  return JSON.stringify({
    kind: "attachment",
    href: normalizeResourceHref(href, resourceId),
    filename,
    ...(mimeType ? { mimeType } : {}),
    resourceId,
  });
}

const ATTACHMENT_KIND_CLASS_PREFIX = "edgeever-attachment-kind-";

function normalizeAttachmentFilename(label: string): string {
  return label.replace(/^\s*(?:附件[：:]|Attachment:)\s*/i, "").trim();
}

function decorateAttachmentLinks(root: ParentNode): void {
  root.querySelectorAll<HTMLAnchorElement>(
    'a.edgeever-attachment-link, a[href*="/api/v1/resources/"]'
  ).forEach((link) => {
    Array.from(link.classList).forEach((className) => {
      if (className.startsWith(ATTACHMENT_KIND_CLASS_PREFIX)) link.classList.remove(className);
    });
    const filename = normalizeAttachmentFilename(link.textContent || "");
    const mimeType = link.getAttribute("data-attachment-mime-type")?.trim() || null;
    link.classList.add(
      "edgeever-attachment-link",
      `${ATTACHMENT_KIND_CLASS_PREFIX}${resolveAttachmentKind(mimeType, filename)}`,
    );
  });
}

type ConfigureOptions = {
  mode?: "viewer" | "editor";
  locale?: string;
  theme?: "light" | "dark";
  placeholder?: string;
  tapToEdit?: boolean;
  autoFocusEnd?: boolean;
};

const startedAt = performance.now();

const TOOLBAR_LABELS: Record<string, Record<MobileEditorLocale, string>> = {
  undo: { "zh-CN": "撤销", "zh-TW": "復原", "en-US": "Undo", ja: "元に戻す", pl: "Cofnij", ru: "Отменить", es: "Deshacer", de: "Rückgängig", fr: "Annuler" },
  redo: { "zh-CN": "重做", "zh-TW": "重做", "en-US": "Redo", ja: "やり直す", pl: "Ponów", ru: "Повторить", es: "Rehacer", de: "Wiederholen", fr: "Rétablir" },
  image: { "zh-CN": "插入图片", "zh-TW": "插入圖片", "en-US": "Insert image", ja: "画像を挿入", pl: "Wstaw obraz", ru: "Вставить изображение", es: "Insertar imagen", de: "Bild einfügen", fr: "Insérer une image" },
  bold: { "zh-CN": "粗体", "zh-TW": "粗體", "en-US": "Bold", ja: "太字", pl: "Pogrubienie", ru: "Полужирный", es: "Negrita", de: "Fett", fr: "Gras" },
  bullet: { "zh-CN": "项目符号列表", "zh-TW": "項目符號清單", "en-US": "Bullet list", ja: "箇条書き", pl: "Lista punktowana", ru: "Маркированный список", es: "Lista con viñetas", de: "Aufzählung", fr: "Liste à puces" },
  task: { "zh-CN": "任务清单", "zh-TW": "待辦清單", "en-US": "Task list", ja: "タスクリスト", pl: "Lista zadań", ru: "Список задач", es: "Lista de tareas", de: "Aufgabenliste", fr: "Liste de tâches" },
  indent: { "zh-CN": "增加列表缩进", "zh-TW": "增加清單縮排", "en-US": "Increase list indent", ja: "リストのインデントを増やす", pl: "Zwiększ wcięcie listy", ru: "Увеличить отступ списка", es: "Aumentar sangría", de: "Einzug vergrößern", fr: "Augmenter le retrait" },
  outdent: { "zh-CN": "减少列表缩进", "zh-TW": "減少清單縮排", "en-US": "Decrease list indent", ja: "リストのインデントを減らす", pl: "Zmniejsz wcięcie listy", ru: "Уменьшить отступ списка", es: "Reducir sangría", de: "Einzug verkleinern", fr: "Diminuer le retrait" },
  quote: { "zh-CN": "引用", "zh-TW": "引用", "en-US": "Block quote", ja: "引用", pl: "Cytat", ru: "Цитата", es: "Cita", de: "Zitat", fr: "Citation" },
  hr: { "zh-CN": "分隔线", "zh-TW": "分隔線", "en-US": "Horizontal rule", ja: "区切り線", pl: "Linia pozioma", ru: "Горизонтальная линия", es: "Línea divisoria", de: "Trennlinie", fr: "Ligne horizontale" },
};

const SUPPORTED_EDITOR_LOCALES = new Set<MobileEditorLocale>([
  "zh-CN",
  "zh-TW",
  "en-US",
  "ja",
  "pl",
  "ru",
  "es",
  "de",
  "fr",
]);

const MOBILE_EDITOR_TOOLBAR_ICONS: Record<MobileEditorToolbarActionId, { dataAction: string; label: string }> = {
  undo: { dataAction: "undo", label: "↩" },
  redo: { dataAction: "redo", label: "↪" },
  image: { dataAction: "image", label: "▧+" },
  bold: { dataAction: "bold", label: "B" },
  heading1: { dataAction: "heading1", label: "H1" },
  heading2: { dataAction: "heading2", label: "H2" },
  heading3: { dataAction: "heading3", label: "H3" },
  bulletList: { dataAction: "bullet", label: "•" },
  orderedList: { dataAction: "orderedList", label: "1." },
  taskList: { dataAction: "task", label: "☑" },
  increaseListIndent: { dataAction: "indent", label: "⇥" },
  decreaseListIndent: { dataAction: "outdent", label: "⇤" },
  blockquote: { dataAction: "quote", label: "❝" },
  codeBlock: { dataAction: "codeBlock", label: "</>" },
  table: { dataAction: "table", label: "⊞" },
  details: { dataAction: "details", label: "▸" },
  horizontalRule: { dataAction: "hr", label: "—" },
};

let mode: "viewer" | "editor" = "viewer";
let locale: MobileEditorLocale = "zh-CN";
let currentPlaceholder = "开始输入…";
let tapToEdit = false;
let suppressChange = false;
let pendingAiSelection: { from: number; to: number; isInline: boolean; documentFingerprint: string } | null = null;

const shellEl = document.getElementById("shell")!;
const editorEl = document.getElementById("editor")!;
const toolbarEl = document.getElementById("toolbar")!;
const slashMenuEl = document.createElement("div");
slashMenuEl.id = "slash-menu";
slashMenuEl.setAttribute("role", "listbox");
slashMenuEl.hidden = true;
shellEl.appendChild(slashMenuEl);

let activeSlashTrigger: MobileSlashTrigger | null = null;
let dismissedSlashFrom: number | null = null;
let slashSelectedIndex = 0;

const { requestResource, resolveResource, hydrateProtectedImages } = createResourceLoader(post);
const diagramController = createViewerDiagramController(editorEl, () => locale);
const { handleResourcePointer } = createResourceInteractionHandlers({
  editorEl,
  getMode: () => mode,
  post,
});

function refreshToolbarLabels() {
  toolbarEl.querySelectorAll<HTMLButtonElement>("button[data-action]").forEach((btn) => {
    const id = (btn.dataset.sharedAction ?? btn.dataset.action ?? "") as MobileEditorToolbarActionId;
    btn.setAttribute(
      "aria-label",
      id in MOBILE_EDITOR_TOOLBAR_ICONS
        ? getMobileEditorToolbarActionLabel(id, locale)
        : (TOOLBAR_LABELS[btn.dataset.action ?? ""]?.[locale] ?? id),
    );
  });
}

function buildExtensions(placeholder: string) {
  return [
    ...createEdgeEverDocumentExtensions({
      mathematics: createEdgeEverMathematics(),
      starterKit: { codeBlock: false, link: false },
      image: createEdgeEverImageExtension({
        getMode: () => mode,
        requestResource,
        post,
      }),
      gallery: createIosImageGallery(() => locale),
      pdf: false,
      file: false,
      pluginEmbed: false,
      table: { table: { resizable: false, renderWrapper: true } },
      markdown: true,
    }),
    NativeAttachmentMetadata,
    CodeBlock.configure({
      languageClassPrefix: "language-",
    }),
    ...createNativeUnsupportedContentExtensions(),
    Placeholder.configure({
      placeholder,
    }),
  ];
}

function emitChange(ed: Editor) {
  try {
    const contentJson = JSON.stringify(restoreNativeEditorContent(ed.getJSON() as TiptapDoc));
    const contentMarkdown = serializeEditorMarkdown(ed);
    post({ type: "change", contentMarkdown, contentJson });
  } catch (error) {
    post({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

function hideSlashMenu() {
  activeSlashTrigger = null;
  slashMenuEl.hidden = true;
  slashMenuEl.innerHTML = "";
}

function runSlashCommand(commandId: MobileSlashCommandId, trigger: MobileSlashTrigger) {
  dismissedSlashFrom = null;
  hideSlashMenu();
  editor.chain().focus().deleteRange({ from: trigger.from, to: trigger.to }).run();
  if (commandId === "image") {
    post({ type: "pickImage" });
    return;
  }
  executeMobileBlockAction(editor, commandId);
  emitChange(editor);
  refreshToolbarState();
}

function syncSlashMenu() {
  if (mode !== "editor") {
    dismissedSlashFrom = null;
    hideSlashMenu();
    return;
  }
  const trigger = getMobileSlashTrigger(editor.state);
  if (!trigger) {
    dismissedSlashFrom = null;
    hideSlashMenu();
    return;
  }
  if (dismissedSlashFrom === trigger.from) {
    hideSlashMenu();
    return;
  }
  activeSlashTrigger = trigger;
  const items = filterMobileSlashCommands(trigger.query, locale);
  slashSelectedIndex = 0;
  slashMenuEl.setAttribute("aria-label", getMobileEditorCopy(locale).slash.title);
  slashMenuEl.innerHTML = "";
  slashMenuEl.classList.remove("is-above");
  try {
    const shellRect = shellEl.getBoundingClientRect();
    const coords = editor.view.coordsAtPos(trigger.to);
    const spaceBelow = shellRect.bottom - coords.bottom;
    const spaceAbove = coords.top - shellRect.top;
    if (spaceBelow < 210 && spaceAbove > spaceBelow) {
      slashMenuEl.classList.add("is-above");
      slashMenuEl.style.top = `${Math.max(48, coords.top - shellRect.top - 8)}px`;
    } else {
      slashMenuEl.style.top = `${Math.min(Math.max(48, coords.bottom - shellRect.top + 6), Math.max(48, shellRect.height - 64))}px`;
    }
  } catch {
    slashMenuEl.style.top = "56px";
  }

  if (items.length === 0) {
    const empty = document.createElement("div");
    empty.className = "slash-empty";
    empty.textContent = getMobileEditorCopy(locale).slash.empty;
    slashMenuEl.appendChild(empty);
  } else {
    items.forEach((item, index) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = index === slashSelectedIndex ? "slash-item is-selected" : "slash-item";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(index === slashSelectedIndex));
      const badge = document.createElement("span");
      badge.className = "slash-badge";
      badge.textContent = item.badge;
      const label = document.createElement("span");
      label.className = "slash-label";
      label.textContent = item.label;
      btn.append(badge, label);
      btn.addEventListener("pointerdown", (e) => e.preventDefault());
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", () => runSlashCommand(item.id, trigger));
      slashMenuEl.appendChild(btn);
    });
  }
  slashMenuEl.hidden = false;
}

const editor = new Editor({
  element: editorEl,
  extensions: buildExtensions("开始书写…"),
  editable: false,
  content: { type: "doc", content: [{ type: "paragraph" }] },
  onUpdate: ({ editor: ed }) => {
    refreshToolbarState();
    syncSlashMenu();
    requestAnimationFrame(() => decorateAttachmentLinks(editorEl));
    if (suppressChange || mode !== "editor") return;
    emitChange(ed);
  },
  onSelectionUpdate: () => {
    refreshToolbarState();
    syncSlashMenu();
  },
  editorProps: {
    attributes: {
      class: "edgeever-prose",
      spellcheck: "true",
    },
    transformPastedHTML(html) {
      return wrapDetailsContentHtml(html);
    },
    handleClick(_view, _pos, event) {
      return handleResourcePointer(event as MouseEvent, "click");
    },
    handleDOMEvents: {
      contextmenu(_view, event) {
        return handleResourcePointer(event, "contextmenu");
      },
      keydown(_view, event) {
        if (slashMenuEl.hidden || !activeSlashTrigger) return false;
        const items = filterMobileSlashCommands(activeSlashTrigger.query, locale);
        if (event.key === "Escape") {
          event.preventDefault();
          dismissedSlashFrom = activeSlashTrigger.from;
          hideSlashMenu();
          return true;
        }
        if (items.length === 0) return false;
        if (event.key === "ArrowDown") {
          event.preventDefault();
          slashSelectedIndex = (slashSelectedIndex + 1) % items.length;
          slashMenuEl.querySelectorAll<HTMLButtonElement>(".slash-item").forEach((el, idx) => {
            el.classList.toggle("is-selected", idx === slashSelectedIndex);
            el.setAttribute("aria-selected", String(idx === slashSelectedIndex));
          });
          return true;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          slashSelectedIndex = (slashSelectedIndex - 1 + items.length) % items.length;
          slashMenuEl.querySelectorAll<HTMLButtonElement>(".slash-item").forEach((el, idx) => {
            el.classList.toggle("is-selected", idx === slashSelectedIndex);
            el.setAttribute("aria-selected", String(idx === slashSelectedIndex));
          });
          return true;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          const chosen = items[Math.min(slashSelectedIndex, items.length - 1)];
          if (chosen) runSlashCommand(chosen.id, activeSlashTrigger);
          return true;
        }
        return false;
      },
    },
  },
});

const outlineController = createOutlineAndScrollController({
  getEditor: () => editor,
  editorEl,
  getMode: () => mode,
  hasViewerDiagram: () => Boolean(diagramController.getDiagram()),
  post,
});

installViewerTapToEdit({
  editor,
  editorEl,
  getMode: () => mode,
  getTapToEdit: () => tapToEdit,
  hasViewerDiagram: () => Boolean(diagramController.getDiagram()),
  post,
});

  editorEl.addEventListener(
    "touchstart",
    (event) => {
      if (mode !== "viewer") {
        touchGesture = null;
        return;
      }
      if (event.touches.length > 1) {
        touchGesture = { startX: 0, startY: 0, startTime: Date.now(), moved: true, multiTouch: true };
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      touchGesture = {
        startX: touch.clientX,
        startY: touch.clientY,
        startTime: Date.now(),
        moved: false,
        multiTouch: false,
      };
    },
    { passive: true },
  );

  editorEl.addEventListener(
    "touchmove",
    (event) => {
      if (!touchGesture) return;
      if (event.touches.length > 1) {
        touchGesture.multiTouch = true;
        touchGesture.moved = true;
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      if (Math.hypot(touch.clientX - touchGesture.startX, touch.clientY - touchGesture.startY) > VIEWER_TAP_MAX_MOVE_PX) {
        touchGesture.moved = true;
      }
    },
    { passive: true },
  );

  editorEl.addEventListener("touchcancel", () => {
    touchGesture = null;
  }, { passive: true });

  editorEl.addEventListener("click", (event) => {
    const gesture = touchGesture;
    touchGesture = null;
    if (mode !== "viewer" || !tapToEdit || viewerDiagram || event.defaultPrevented) return;
    if (gesture) {
      const validTap = !gesture.moved
        && !gesture.multiTouch
        && isViewerTapWithinThreshold({
          startX: gesture.startX,
          startY: gesture.startY,
          endX: event.clientX,
          endY: event.clientY,
          durationMs: Date.now() - gesture.startTime,
        });
      if (!validTap) return;
    }
    dispatchViewerBodyEdit(event, "tapEdit");
  });

  editorEl.addEventListener("dblclick", (event) => {
    if (mode !== "viewer" || tapToEdit || viewerDiagram) return;
    dispatchViewerBodyEdit(event, "doubleTap");
  });
})();

/**
 * Android parity:
 * - attachment link → always resource action sheet
 * - viewer image click → fullscreen preview
 * - viewer image long-press / contextmenu → resource action sheet
 * - editor image click inside nodeView → select + width bar (owned by nodeView)
 * - editor image ⋯ → resource action sheet (owned by nodeView)
 */
let suppressAttachmentClickUntil = 0;

function handleResourcePointer(event: Event, kind: "click" | "contextmenu"): boolean {
  const target = event.target as HTMLElement | null;
  if (!target) return false;

  // Size / ⋯ controls own their gestures — never intercept from PM handleClick.
  if (
    target.closest(".edgeever-image-size-controls") ||
    target.closest(".edgeever-image-actions") ||
    target.closest(".edgeever-image-size-button")
  ) {
    return true;
  }

  const link = target.closest("a");
  if (link instanceof HTMLAnchorElement) {
    const href = link.getAttribute("href") || "";
    if (isProtectedResource(href) || getResourceIdFromHref(href)) {
      if (kind === "click" && Date.now() < suppressAttachmentClickUntil) {
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
      const mimeType = link.getAttribute("data-attachment-mime-type")?.trim() || undefined;
      const json = buildAttachmentTargetJson(href, link.textContent || "", mimeType);
      if (json) {
        event.preventDefault();
        event.stopPropagation();
        const isVideo = isNativeVideoAttachment(link.textContent || "", mimeType, link.className);
        const moreControlTap = event instanceof MouseEvent
          && isAttachmentMoreControlTap(event, link.getBoundingClientRect());
        if (mode === "viewer" && kind === "click" && isVideo && !moreControlTap) {
          post({ type: "videoPreview", targetJson: json });
        } else {
          post({ type: "resourcePress", targetJson: json });
        }
        return true;
      }
    }
  }

  const img = target.closest("img");
  if (img instanceof HTMLImageElement) {
    // Custom image nodeView owns image taps (select/preview/⋯).
    if (img.closest("figure.edgeever-image-node") && kind === "click") {
      return false;
    }

    const src = img.dataset.originalSrc || img.getAttribute("src") || "";
    const protectedSrc =
      img.dataset.originalSrc ||
      (isProtectedResource(src) || getResourceIdFromHref(src) ? src : "");
    if (!protectedSrc && !getResourceIdFromHref(src)) {
      // Non-protected image — still allow preview of data: display src in viewer.
      if (mode === "viewer" && kind === "click" && src) {
        event.preventDefault();
        post({
          type: "imagePreview",
          source: src,
          alt: img.getAttribute("alt") || "",
        });
        return true;
      }
      return false;
    }
    const hrefForMenu = protectedSrc || src;
    const filename = img.getAttribute("alt") || "image";

    // Long-press / context menu → resource actions (editor + viewer).
    if (kind === "contextmenu") {
      const json = buildImageTargetJson(hrefForMenu, filename);
      if (json) {
        event.preventDefault();
        event.stopPropagation();
        post({ type: "resourcePress", targetJson: json });
        return true;
      }
    }

    // Viewer plain tap on bare <img> (no nodeView) → preview.
    if (mode === "viewer" && kind === "click") {
      event.preventDefault();
      event.stopPropagation();
      post({
        type: "imagePreview",
        source: hrefForMenu,
        alt: filename,
      });
      return true;
    }
  }

  return false;
}

// Long-press on images and attachments (mobile WebView often does not fire contextmenu reliably).
(() => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let startTarget: { kind: "image"; el: HTMLImageElement } | { kind: "attachment"; el: HTMLAnchorElement } | null = null;
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    startTarget = null;
  };
  editorEl.addEventListener(
    "touchstart",
    (event) => {
      const el = event.target as HTMLElement | null;
      const link = el?.closest<HTMLAnchorElement>('a.edgeever-attachment-link, a[href*="/api/v1/resources/"]');
      if (link instanceof HTMLAnchorElement) {
        startTarget = { kind: "attachment", el: link };
      } else {
        const img = el?.closest("img");
        if (img instanceof HTMLImageElement) startTarget = { kind: "image", el: img };
      }
      if (!startTarget) return;
      timer = setTimeout(() => {
        if (!startTarget) return;
        if (startTarget.kind === "attachment") {
          const href = startTarget.el.getAttribute("href") || "";
          const mimeType = startTarget.el.getAttribute("data-attachment-mime-type")?.trim() || undefined;
          const json = buildAttachmentTargetJson(href, startTarget.el.textContent || "", mimeType);
          if (json) {
            suppressAttachmentClickUntil = Date.now() + 700;
            post({ type: "resourcePress", targetJson: json });
          }
        } else {
          const src = startTarget.el.dataset.originalSrc || startTarget.el.getAttribute("src") || "";
          const json = buildImageTargetJson(src, startTarget.el.getAttribute("alt") || "image");
          if (json) post({ type: "resourcePress", targetJson: json });
        }
        clear();
      }, 480);
    },
    { passive: true }
  );
  editorEl.addEventListener("touchend", clear, { passive: true });
  editorEl.addEventListener("touchmove", clear, { passive: true });
  editorEl.addEventListener("touchcancel", clear, { passive: true });
})();

const LITERAL_DOLLAR_PLACEHOLDER = "\uE000edgeever-dollar\uE001";

const protectLiteralDollarPairs = (value: unknown): unknown => {
  if (!value || typeof value !== "object") return value;
  const node = value as { type?: unknown; text?: unknown; content?: unknown };
  if (node.type === "text" && typeof node.text === "string") {
    const dollarCount = Array.from(node.text).filter((character) => character === "$").length;
    return dollarCount >= 2
      ? { ...node, text: node.text.replaceAll("$", LITERAL_DOLLAR_PLACEHOLDER) }
      : value;
  }
  return Array.isArray(node.content)
    ? { ...node, content: node.content.map(protectLiteralDollarPairs) }
    : value;
};

const serializeEditorMarkdown = (ed: Editor) => {
  return docToMarkdown(restoreNativeEditorContent(ed.getJSON() as TiptapDoc));
};

let pendingAiSelection: { from: number; to: number; isInline: boolean; documentFingerprint: string } | null = null;

const serializeSelectionMarkdown = (ed: Editor, from: number, to: number) => {
  const manager = (ed.storage as { markdown?: { manager?: { serialize?: (doc: unknown) => string } } })
    .markdown?.manager;
  const content = ed.state.doc.slice(from, to).content.toJSON();
  if (manager?.serialize) {
    return manager
      .serialize(protectLiteralDollarPairs({ type: "doc", content }))
      .replaceAll(LITERAL_DOLLAR_PLACEHOLDER, "\\$");
  }
  return ed.state.doc.textBetween(from, to, "\n\n");
};

type AiSelectionContext = {
  from: number;
  to: number;
  isInline: boolean;
  markdown: string;
  text: string;
};

type ParsedMarkdownNode = {
  type?: string;
  text?: string;
  content?: ParsedMarkdownNode[];
  [key: string]: unknown;
};

const AI_INLINE_SENTINEL = "edgeever-inline-sentinel";

const serializeInlineSelectionMarkdown = (ed: Editor, content: unknown[], fallback: string) => {
  const manager = (ed.storage as { markdown?: { manager?: { serialize?: (doc: unknown) => string } } })
    .markdown?.manager;
  if (!manager?.serialize) return fallback;
  return manager
    .serialize(protectLiteralDollarPairs({ type: "doc", content: [{ type: "paragraph", content }] }))
    .replaceAll(LITERAL_DOLLAR_PLACEHOLDER, "\\$");
};

const getAiSelectionContext = (ed: Editor): AiSelectionContext | null => {
  const selection = ed.state.selection;
  if (selection.empty || selection.from >= selection.to) return null;

  const selectedTextblocks: Array<{
    node: ProseMirrorNode;
    contentFrom: number;
    contentTo: number;
    from: number;
    to: number;
  }> = [];
  ed.state.doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (!node.isTextblock) return true;
    const contentFrom = pos + 1;
    const contentTo = contentFrom + node.content.size;
    const from = Math.max(selection.from, contentFrom);
    const to = Math.min(selection.to, contentTo);
    if (to > from) selectedTextblocks.push({ node, contentFrom, contentTo, from, to });
    return false;
  });

  if (selectedTextblocks.length === 1) {
    const block = selectedTextblocks[0];
    const selectedBlock = block.node.cut(
      block.from - block.contentFrom,
      block.to - block.contentFrom,
    ).toJSON() as { content?: unknown[] };
    const text = ed.state.doc.textBetween(block.from, block.to, "\n");
    const markdown = serializeInlineSelectionMarkdown(ed, selectedBlock.content ?? [], text).trim();
    return markdown
      ? { from: block.from, to: block.to, isInline: true, markdown, text }
      : null;
  }

  const markdown = serializeSelectionMarkdown(ed, selection.from, selection.to).trim();
  return markdown
    ? {
        from: selection.from,
        to: selection.to,
        isInline: false,
        markdown,
        text: ed.state.doc.textBetween(selection.from, selection.to, "\n\n"),
      }
    : null;
};

const parseAiSelectionReplacement = (ed: Editor, draft: string, isInline: boolean): unknown[] => {
  const manager = (ed.storage as { markdown?: { manager?: { parse?: (value: string) => { content?: unknown[] } } } })
    .markdown?.manager;
  const normalizedDraft = draft.trim();
  const blockContent = manager?.parse?.(normalizedDraft).content ?? [{ type: "text", text: normalizedDraft }];
  if (!isInline) return blockContent;

  const inlineDraft = normalizedDraft.replace(/\s*\n+\s*/g, " ");
  const inlineContent = manager?.parse?.(`${AI_INLINE_SENTINEL}${inlineDraft}`).content;
  const paragraph = inlineContent?.length === 1 ? inlineContent[0] as ParsedMarkdownNode : null;
  const paragraphContent = paragraph?.type === "paragraph" ? paragraph.content ?? [] : [];
  const firstNode = paragraphContent[0];
  if (firstNode?.type !== "text" || typeof firstNode.text !== "string" || !firstNode.text.startsWith(AI_INLINE_SENTINEL)) {
    return [{ type: "text", text: inlineDraft }];
  }

  const firstText = firstNode.text.slice(AI_INLINE_SENTINEL.length);
  return [
    ...(firstText ? [{ ...firstNode, text: firstText }] : []),
    ...paragraphContent.slice(1),
  ];
};

function emitChange(ed: Editor) {
  try {
    const contentJson = JSON.stringify(restoreNativeEditorContent(ed.getJSON() as TiptapDoc));
    const contentMarkdown = serializeEditorMarkdown(ed);
    post({ type: "change", contentMarkdown, contentJson });
  } catch (error) {
    post({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

type EditorSearchMatch = { from: number; to: number };

function getEditorSearchMatches(ed: Editor, query: string): EditorSearchMatch[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle.length === 0) return [];

  const characters: Array<{ char: string; pos: number }> = [];
  let previousTextEnd: number | null = null;
  ed.state.doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    if (previousTextEnd !== null && pos > previousTextEnd) {
      characters.push({ char: "\u0000", pos: -1 });
    }
    for (let index = 0; index < node.text.length; index += 1) {
      characters.push({ char: node.text[index] ?? "", pos: pos + index });
    }
    previousTextEnd = pos + node.text.length;
  });

  const haystack = characters.map((item) => item.char).join("").toLocaleLowerCase();
  const matches: EditorSearchMatch[] = [];
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    const start = characters[index];
    const end = characters[index + needle.length - 1];
    if (start && end && start.pos >= 0 && end.pos >= 0) {
      matches.push({ from: start.pos, to: end.pos + 1 });
    }
    index = haystack.indexOf(needle, index + needle.length);
  }
  return matches;
}

const activeListItemType = () => editor.isActive("taskItem") ? "taskItem" : "listItem";

function setToolbarVisible(visible: boolean) {
  toolbarEl.classList.toggle("editor-mode", visible);
  toolbarEl.innerHTML = "";
  if (!visible) {
    hideSlashMenu();
    return;
  }
  const runAction = (actionId: MobileEditorToolbarActionId) => {
    if (actionId === "undo") editor.chain().focus().undo().run();
    else if (actionId === "redo") editor.chain().focus().redo().run();
    else if (actionId === "image") post({ type: "pickImage" });
    else if (actionId === "increaseListIndent") editor.chain().focus().sinkListItem(activeListItemType()).run();
    else if (actionId === "decreaseListIndent") editor.chain().focus().liftListItem(activeListItemType()).run();
    else executeMobileBlockAction(editor, actionId);
  };
  for (const { id } of MOBILE_EDITOR_TOOLBAR_ACTIONS) {
    const meta = MOBILE_EDITOR_TOOLBAR_ICONS[id];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = meta.label;
    btn.dataset.action = meta.dataAction;
    btn.dataset.sharedAction = id;
    btn.setAttribute("aria-label", getMobileEditorToolbarActionLabel(id, locale));
    btn.addEventListener("pointerdown", (e) => e.preventDefault());
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", () => {
      runAction(id);
      if (id !== "image") emitChange(editor);
      refreshToolbarState();
    });
    toolbarEl.appendChild(btn);
  }
  refreshToolbarState();
}

function refreshToolbarState() {
  const active: Record<string, boolean> = {
    bold: editor.isActive("bold"),
    heading1: editor.isActive("heading", { level: 1 }),
    heading2: editor.isActive("heading", { level: 2 }),
    heading3: editor.isActive("heading", { level: 3 }),
    bullet: editor.isActive("bulletList"),
    orderedList: editor.isActive("orderedList"),
    task: editor.isActive("taskList"),
    quote: editor.isActive("blockquote"),
    codeBlock: editor.isActive("codeBlock"),
    table: editor.isActive("table"),
    details: editor.isActive("details"),
  };
  const historyEnabled = (command: "undo" | "redo") => {
    try {
      return editor.can().chain().focus()[command]().run();
    } catch {
      return false;
    }
  };
  const enabled: Record<string, boolean> = {
    undo: historyEnabled("undo"),
    redo: historyEnabled("redo"),
  };
  toolbarEl.querySelectorAll<HTMLButtonElement>("button[data-action]").forEach((button) => {
    const actionId = button.dataset.action ?? "";
    button.classList.toggle("is-active", active[actionId] ?? false);
    if (actionId in enabled) button.disabled = !enabled[actionId];
  });
}

async function afterContentSet(theme: "light" | "dark" = "light") {
  editorEl.querySelectorAll<HTMLElement>("[data-placeholder]").forEach((element) => {
    element.dataset.placeholder = currentPlaceholder;
  });
  decorateAttachmentLinks(editorEl);
  await hydrateProtectedImages(editorEl);
  if (mode === "viewer") {
    const diagram = diagramController.getDiagram();
    if (!diagram || !diagramController.render(editorEl, diagram, theme)) {
      diagramController.clear();
      await renderMermaidBlocks(editorEl, theme);
    }
  }
}

const api: EdgeEverEditorAPI = {
  resetReaderScroll: outlineController.resetReaderScroll,
  scrollToHeading: outlineController.scrollToHeading,
  resolveResource,
  exportImage(request) {
    void exportNoteImage(editor, request, post);
  },
  configure(opts) {
    const nextMode = opts.mode === "editor" ? "editor" : "viewer";
    const modeChanged = nextMode !== mode;
    mode = nextMode;
    tapToEdit = mode === "viewer" && Boolean(opts.tapToEdit);
    locale = opts.locale && SUPPORTED_EDITOR_LOCALES.has(opts.locale as MobileEditorLocale)
      ? (opts.locale as MobileEditorLocale)
      : "zh-CN";
    refreshToolbarLabels();
    // Configuring a reused WebView is not a document edit. TipTap otherwise emits
    // an update for its old (often empty) body before native pushes the share seed.
    editor.setEditable(mode === "editor", false);
    if (modeChanged) {
      // Without that update event, node views that hide editing controls (the image
      // gallery toolbar) keep their old state. A no-op transaction refreshes them
      // without recording history or triggering a save.
      editor.view.dispatch(editor.state.tr.setMeta("addToHistory", false).setMeta("preventUpdate", true));
    }
    setToolbarVisible(mode === "editor");
    document.documentElement.dataset.theme = opts.theme || "light";
    document.body.classList.toggle("viewer-mode", mode === "viewer");
    document.body.classList.toggle("editor-mode", mode === "editor");
    if (opts.placeholder) {
      currentPlaceholder = opts.placeholder;
      editorEl.querySelectorAll<HTMLElement>("[data-placeholder]").forEach((element) => {
        element.dataset.placeholder = currentPlaceholder;
      });
    }
    // Match Evernote-style edit entry: focus the surface when entering editor mode
    // unless the native runtime owns initial cursor positioning.
    if (mode === "editor" && modeChanged && opts.autoFocusEnd !== false) {
      requestAnimationFrame(() => {
        try {
          editor.commands.focus("end");
        } catch {
          /* ignore */
        }
      });
    }
    void afterContentSet(opts.theme || "light");
    outlineController.syncOutline(true);
  },

  setMarkdown(md) {
    suppressChange = true;
    const diagram = mode === "viewer" ? parseDiagramDocument(md) : null;
    diagramController.setDiagram(diagram);
    // Valid IR is drawn by read-only X6. Do not inject a hidden Mermaid
    // document into TipTap; invalid envelopes keep the stripped fence.
    const displayMarkdown = mode === "viewer"
      ? (diagram ? "" : stripDiagramDocumentMarker(md))
      : md;
    try {
      editor.commands.setContent(displayMarkdown || "", { contentType: "markdown" } as never);
    } catch {
      try {
        const manager = (editor.storage as { markdown?: { manager?: { parse: (s: string) => unknown } } }).markdown
          ?.manager;
        if (manager) {
          editor.commands.setContent(manager.parse(displayMarkdown || "") as never);
        } else {
          throw new Error("no markdown manager");
        }
      } catch {
        editor.commands.setContent({
          type: "doc",
          content: [{ type: "paragraph", content: displayMarkdown ? [{ type: "text", text: displayMarkdown }] : [] }],
        });
      }
    }
    // Keep editability. Do NOT focus("end") here — native re-pushes content on SwiftUI
    // updates while typing; focusing would yank the caret to the document bottom mid-edit.
    editor.setEditable(mode === "editor");
    clearMobileEditorUndoHistory(editor);
    refreshToolbarState();
    suppressChange = false;
    void afterContentSet((document.documentElement.dataset.theme as "light" | "dark") || "light");
    outlineController.syncOutline(true);
  },

  setDocumentFromJSON(json) {
    suppressChange = true;
    diagramController.setDiagram(null);
    diagramController.clear();
    try {
      const doc = JSON.parse(json) as TiptapDoc;
      editor.commands.setContent(prepareNativeEditorContent(
        resolveNativeAttachmentContent(doc),
        locale,
      ));
    } catch {
      editor.commands.setContent({ type: "doc", content: [{ type: "paragraph" }] });
    }
    editor.setEditable(mode === "editor");
    clearMobileEditorUndoHistory(editor);
    refreshToolbarState();
    suppressChange = false;
    void afterContentSet((document.documentElement.dataset.theme as "light" | "dark") || "light");
    outlineController.syncOutline(true);
  },

  getMarkdown() {
    return serializeEditorMarkdown(editor);
  },

  getDocument() {
    return JSON.stringify(restoreNativeEditorContent(editor.getJSON() as TiptapDoc));
  },

  captureSelection() {
    const context = getAiSelectionContext(editor);
    if (!context) {
      pendingAiSelection = null;
      return null;
    }
    pendingAiSelection = {
      from: context.from,
      to: context.to,
      isInline: context.isInline,
      documentFingerprint: JSON.stringify(editor.getJSON()),
    };
    return JSON.stringify({
      from: context.from,
      to: context.to,
      markdown: context.markdown,
      text: context.text,
    });
  },

  applySelectionDraft(markdown, applyMode) {
    const range = pendingAiSelection;
    if (!range || !markdown.trim()) return false;
    if (JSON.stringify(editor.getJSON()) !== range.documentFingerprint) {
      pendingAiSelection = null;
      return false;
    }
    const docSize = editor.state.doc.content.size;
    const from = Math.min(Math.max(range.from, 0), docSize);
    const to = Math.min(Math.max(range.to, from), docSize);
    try {
      const manager = (editor.storage as { markdown?: { manager?: { parse?: (value: string) => { content?: unknown[] } } } })
        .markdown?.manager;
      const parsed = manager?.parse?.(markdown);
      const content = applyMode === "replace"
        ? parseAiSelectionReplacement(editor, markdown, range.isInline)
        : parsed?.content ?? markdown;
      const insertRange = applyMode === "append" ? { from: to, to } : { from, to };
      editor.chain().focus().insertContentAt(insertRange, content as never).run();
      pendingAiSelection = null;
      emitChange(editor);
      return true;
    } catch {
      return false;
    }
  },

  undo() {
    if (!editor.can().undo()) return false;
    const changed = editor.commands.undo();
    if (changed) emitChange(editor);
    return changed;
  },

  focusEnd() {
    try {
      editor.commands.focus("end");
    } catch {
      /* ignore */
    }
    // iOS WKWebView: TipTap selection alone may not move DOM focus to the contenteditable.
    // Explicitly focus ProseMirror so the software keyboard can attach after native first-responder.
    try {
      const dom = editor.view?.dom as HTMLElement | undefined;
      if (dom && typeof dom.focus === "function") {
        dom.focus({ preventScroll: true });
      }
    } catch {
      /* ignore */
    }
  },

  focusAtTarget(targetJsonOrObj) {
    let target: MobileViewerBodyFocusTarget | null = null;
    if (typeof targetJsonOrObj === "string") {
      try {
        const parsed = JSON.parse(targetJsonOrObj) as Partial<MobileViewerBodyFocusTarget>;
        if (typeof parsed?.pos === "number" && Number.isFinite(parsed.pos)) {
          target = {
            pos: parsed.pos,
            textOffset: typeof parsed.textOffset === "number" && Number.isFinite(parsed.textOffset) ? parsed.textOffset : 0,
            viewportOffsetY: typeof parsed.viewportOffsetY === "number" && Number.isFinite(parsed.viewportOffsetY) ? parsed.viewportOffsetY : undefined,
            scrollTop: typeof parsed.scrollTop === "number" && Number.isFinite(parsed.scrollTop) ? parsed.scrollTop : undefined,
          };
        }
      } catch {
        target = null;
      }
    } else if (targetJsonOrObj && typeof targetJsonOrObj.pos === "number" && Number.isFinite(targetJsonOrObj.pos)) {
      target = targetJsonOrObj;
    }
    if (!target) {
      api.focusEnd();
      return;
    }

    try {
      const pos = resolveEditorFocusPosition(editor, target);
      editor.commands.focus(pos, { scrollIntoView: false });
    } catch {
      /* ignore */
    }
    try {
      const dom = editor.view?.dom as HTMLElement | undefined;
      if (dom && typeof dom.focus === "function") {
        dom.focus({ preventScroll: true });
      }
    } catch {
      /* ignore */
    }
    requestAnimationFrame(() => {
      outlineController.scrollPositionIntoView(editor.state.selection.head, target?.viewportOffsetY);
    });
  },

  ensureCaretVisible() {
    try {
      const dom = editor.view?.dom as HTMLElement | undefined;
      if (dom && document.activeElement !== dom && typeof dom.focus === "function") {
        dom.focus({ preventScroll: true });
      }
      outlineController.scrollPositionIntoView(editor.state.selection.head);
    } catch {
      /* ignore */
    }
  },

  flush() {
    emitChange(editor);
  },

  exec(actionId) {
    const map: Record<string, () => void> = {
      bold: () => executeMobileBlockAction(editor, "bold"),
      heading1: () => executeMobileBlockAction(editor, "heading1"),
      heading2: () => executeMobileBlockAction(editor, "heading2"),
      heading3: () => executeMobileBlockAction(editor, "heading3"),
      bulletList: () => executeMobileBlockAction(editor, "bulletList"),
      orderedList: () => executeMobileBlockAction(editor, "orderedList"),
      taskList: () => executeMobileBlockAction(editor, "taskList"),
      blockquote: () => executeMobileBlockAction(editor, "blockquote"),
      horizontalRule: () => executeMobileBlockAction(editor, "horizontalRule"),
      codeBlock: () => executeMobileBlockAction(editor, "codeBlock"),
      table: () => executeMobileBlockAction(editor, "table"),
      details: () => executeMobileBlockAction(editor, "details"),
    };
    map[actionId]?.();
    emitChange(editor);
    refreshToolbarState();
  },

  beginImageUpload(uploadId, previewDataUrl) {
    editor
      .chain()
      .focus()
      .setImage({ src: previewDataUrl, alt: uploadId, width: NEW_IMAGE_WIDTH_PERCENT })
      .run();
    // mark last image
    const imgs = editorEl.querySelectorAll("img");
    const last = imgs[imgs.length - 1] as HTMLImageElement | undefined;
    if (last) last.dataset.uploadId = uploadId;
    emitChange(editor);
  },

  completeImageUpload(uploadId, imageUrl, alt) {
    if (!editor.isEditable) return;
    editor.view.dispatch(createImageInsertTransaction(editor.state, {
      src: imageUrl,
      alt: alt || uploadId || "",
      width: NEW_IMAGE_WIDTH_PERCENT,
    }));
    emitChange(editor);
  },

  groupImages(sources) {
    const grouped = groupUploadedImages(editor, sources);
    if (grouped) emitChange(editor);
    return grouped;
  },

  cancelImageUpload(uploadId) {
    const img = editorEl.querySelector(`img[data-upload-id="${uploadId}"]`);
    img?.remove();
    emitChange(editor);
  },

  search(query, requestedIndex) {
    const matches = getEditorSearchMatches(editor, query);
    const index = matches.length > 0
      ? Math.min(Math.max(Number.isFinite(requestedIndex) ? requestedIndex : 0, 0), matches.length - 1)
      : 0;
    const match = matches[index];
    if (match) {
      editor.commands.setTextSelection({ from: match.from, to: match.to });
      try {
        const dom = editor.view.domAtPos(match.from).node;
        const element = dom instanceof Element ? dom : dom.parentElement;
        element?.scrollIntoView({ block: "center", behavior: "smooth" });
      } catch {
        /* ignore */
      }
    }
    post({ type: "searchResult", count: matches.length, index });
  },
};

(window as unknown as { EdgeEverEditor: EdgeEverEditorAPI }).EdgeEverEditor = api;
setToolbarVisible(false);
post({ type: "ready", startupMs: Math.round(performance.now() - startedAt) });
