import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ChevronRight, Cloud, Server } from "lucide-react";
import {
  beginExtensionCloudOAuth,
  completeExtensionCloudOAuthCallback,
  EXTENSION_CLOUD_ORIGIN,
  type ExtensionCloudOAuthProvider,
} from "../cloud-oauth";
import {
  DEFAULT_SETTINGS,
  getInstancePermissionPattern,
  getSettings,
  isManagedCloudInstanceUrl,
  listNotebooks,
  normalizeInstanceUrl,
  requestInstancePermission,
  saveSettings,
  testConnection,
  type ExtensionSettings,
  type Notebook,
} from "../extension";
import {
  getActiveConnectionMode,
  getInitialConnectionMode,
  getInitialSelfHostedDraft,
  resolveNotebookIdOnConnectionChange,
  type ConnectionMode,
  type SelfHostedDraft,
} from "../options-state";
import { getDiagnosticInfo, diagnosticText, type DiagnosticInfo } from "../diagnostics";
import { t } from "../i18n";
import { Button, Input, Status, type Feedback } from "./primitives";
import { platformGroups } from "./platforms";

const diagnosticFields = [
  ["extensionVersion", "extensionVersion"], ["manifestVersion", "manifestVersion"], ["browserVersion", "browser"],
  ["systemVersion", "system"], ["extensionId", "extensionId"], ["instanceOrigin", "instanceOrigin"], ["instancePermission", "instancePermission"],
] as const;
const selectStyle = "h-10 w-full rounded-md border border-border bg-card px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 disabled:opacity-50";

async function preloadNotebooksIfPermitted(settings: ExtensionSettings): Promise<Notebook[] | null> {
  if (!settings.instanceUrl.trim() || !settings.token.trim()) return null;
  if (typeof chrome.permissions?.contains !== "function") return null;
  try {
    const pattern = getInstancePermissionPattern(settings.instanceUrl);
    const granted = await chrome.permissions.contains({ origins: [pattern] });
    if (!granted) return null;
    const result = await listNotebooks(settings);
    return result.notebooks;
  } catch {
    return null;
  }
}

async function preloadNotebooksIfPermitted(settings: ExtensionSettings): Promise<Notebook[] | null> {
  if (!settings.instanceUrl.trim() || !settings.token.trim()) return null;
  if (typeof chrome.permissions?.contains !== "function") return null;
  try {
    const pattern = getInstancePermissionPattern(settings.instanceUrl);
    const granted = await chrome.permissions.contains({ origins: [pattern] });
    if (!granted) return null;
    const result = await listNotebooks(settings);
    return result.notebooks;
  } catch {
    return null;
  }
}

export function Options() {
  const requestedOrigin = new URLSearchParams(window.location.search).get("modelOrigin");
  const modelOrigin = requestedOrigin && /^https?:\/\/[^/]+\/\*$/.test(requestedOrigin) ? requestedOrigin : null;
  const [modelAccess, setModelAccess] = useState(false);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelFeedback, setModelFeedback] = useState<Feedback>({ message: "" });

  const [savedSettings, setSavedSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const [selectedMode, setSelectedMode] = useState<ConnectionMode>("cloud");
  const [selfHostedDraft, setSelfHostedDraft] = useState<SelfHostedDraft>({ instanceUrl: "", token: "" });

  const [ready, setReady] = useState(false);
  const [notebooks, setNotebooks] = useState<Notebook[]>([]);
  const [notebooksInstanceUrl, setNotebooksInstanceUrl] = useState("");
  const [diagnostics, setDiagnostics] = useState<DiagnosticInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [copyBusy, setCopyBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>({ message: "" });
  const [prefFeedback, setPrefFeedback] = useState<Feedback>({ message: "" });
  const [copyFeedback, setCopyFeedback] = useState<Feedback>({ message: "" });

  const oauthStackRef = useRef<HTMLDivElement | null>(null);
  const [oauthLabelWidth, setOauthLabelWidth] = useState<number | null>(null);

  const activeMode = getActiveConnectionMode(savedSettings);
  const connectedToCloud = activeMode === "cloud";

  useLayoutEffect(() => {
    if (selectedMode !== "cloud" || connectedToCloud) return;
    const container = oauthStackRef.current;
    if (!container) return;
    const labels = Array.from(container.querySelectorAll<HTMLElement>("[data-oauth-label]"));
    for (const el of labels) el.style.minWidth = "";
    let maxWidth = 0;
    for (const el of labels) {
      const w = el.getBoundingClientRect().width;
      if (w > maxWidth) maxWidth = w;
    }
    setOauthLabelWidth(maxWidth > 0 ? Math.ceil(maxWidth) : null);
  }, [selectedMode, connectedToCloud, ready]);

  useEffect(() => {
    let active = true;
    void getSettings().then(async value => {
      if (!active) return;
      let nextValue = value;
      let loadedFromOAuth = false;
      const oauthResult = await completeExtensionCloudOAuthCallback({ search: window.location.search });
      if (oauthResult) {
        window.history.replaceState({}, document.title, window.location.pathname);
        if (oauthResult.ok) {
          const sameOrigin = normalizeInstanceUrl(value.instanceUrl) === normalizeInstanceUrl(oauthResult.instanceUrl);
          nextValue = {
            ...value,
            instanceUrl: oauthResult.instanceUrl,
            token: oauthResult.sessionToken,
            notebookId: sameOrigin ? value.notebookId : "",
          };
          await saveSettings(nextValue);
          if (active) {
            setSavedSettings(nextValue);
            setSelectedMode("cloud");
            setSelfHostedDraft({ instanceUrl: "", token: "" });
            setReady(true);
          }
          try {
            const found = await testConnection(nextValue);
            loadedFromOAuth = true;
            if (active) {
              setNotebooks(found);
              setNotebooksInstanceUrl(normalizeInstanceUrl(nextValue.instanceUrl));
              setFeedback({
                message: t(found.length === 1 ? "connectionSuccessOne" : "connectionSuccessMany", String(found.length)),
                kind: "success",
              });
            }
          } catch {
            if (active) setFeedback({ message: t("settingsSaved"), kind: "success" });
          }
        } else if (active) {
          setSavedSettings(value);
          setSelectedMode(getInitialConnectionMode(value));
          setSelfHostedDraft(getInitialSelfHostedDraft(value));
          setReady(true);
          if (oauthResult.code !== "oauth_cancelled") {
            setSelectedMode("cloud");
            setFeedback({ message: t("quickSignInFailed"), kind: "error" });
          }
        }
      } else {
        setSavedSettings(value);
        setSelectedMode(getInitialConnectionMode(value));
        setSelfHostedDraft(getInitialSelfHostedDraft(value));
        setReady(true);
      }

      const [info, preloaded] = await Promise.all([
        getDiagnosticInfo(nextValue),
        loadedFromOAuth ? Promise.resolve(null) : preloadNotebooksIfPermitted(nextValue),
      ]);
      if (!active) return;
      setDiagnostics(info);
      if (preloaded) {
        setNotebooks(preloaded);
        setNotebooksInstanceUrl(normalizeInstanceUrl(nextValue.instanceUrl));
      }
    }).catch(error => {
      if (active) {
        setReady(true);
        setFeedback({ message: error instanceof Error ? error.message : t("settingsSaveFailed"), kind: "error" });
      }
    });
    return () => { active = false; };
  }, []);

  function switchMode(mode: ConnectionMode) {
    if (mode === selectedMode) return;
    setSelectedMode(mode);
    setFeedback({ message: "" });
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, mode: ConnectionMode) {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next: ConnectionMode = mode === "cloud" ? "self-hosted" : "cloud";
    switchMode(next);
    document.getElementById(next === "cloud" ? "tab-cloud" : "tab-self-hosted")?.focus();
  }

  async function testCurrent() {
    if (busy || !ready) return;
    setBusy(true);
    setFeedback({ message: t("connecting") });
    const target: ExtensionSettings = {
      ...savedSettings,
      instanceUrl: draft.instanceUrl.trim(),
      token: draft.token.trim(),
    };
    try {
      const found = await testConnection(target);
      setNotebooks(found);
      setNotebooksInstanceUrl(normalizeInstanceUrl(target.instanceUrl));
      setFeedback({ message: t(found.length === 1 ? "connectionSuccessOne" : "connectionSuccessMany", String(found.length)), kind: "success" });
      setDiagnostics(await getDiagnosticInfo(savedSettings));
    } catch (error) {
      setFeedback({ message: error instanceof Error ? error.message : t("connectionFailed"), kind: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function runConnectionTest(target: ExtensionSettings) {
    if (busy || !ready) return;
    setBusy(true);
    setFeedback({ message: t("connecting") });
    try {
      const found = await testConnection(target);
      setNotebooks(found);
      setNotebooksInstanceUrl(normalizeInstanceUrl(target.instanceUrl));
      setFeedback({ message: t(found.length === 1 ? "connectionSuccessOne" : "connectionSuccessMany", String(found.length)), kind: "success" });
      setDiagnostics(await getDiagnosticInfo(savedSettings));
    } catch (error) {
      setFeedback({ message: error instanceof Error ? error.message : t("connectionFailed"), kind: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function testCloud() {
    await runConnectionTest(savedSettings);
  }

  async function testSelfHosted() {
    await runConnectionTest({
      ...savedSettings,
      instanceUrl: selfHostedDraft.instanceUrl.trim(),
      token: selfHostedDraft.token.trim(),
    });
  }

  async function saveSelfHosted(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    try {
      const nextInstanceUrl = selfHostedDraft.instanceUrl.trim();
      const nextToken = selfHostedDraft.token.trim();
      const nextNotebookId = resolveNotebookIdOnConnectionChange({
        currentInstanceUrl: savedSettings.instanceUrl,
        nextInstanceUrl,
        currentNotebookId: savedSettings.notebookId,
        loadedNotebooksInstanceUrl: notebooksInstanceUrl,
        loadedNotebooks: notebooks,
      });
      const next: ExtensionSettings = {
        ...savedSettings,
        instanceUrl: nextInstanceUrl,
        token: nextToken,
        notebookId: nextNotebookId,
      };
      await saveSettings(next);
      setSavedSettings(next);
      const nextNormalized = normalizeInstanceUrl(nextInstanceUrl);
      if (notebooksInstanceUrl && notebooksInstanceUrl !== nextNormalized) {
        setNotebooks([]);
        setNotebooksInstanceUrl("");
      }
      if (isManagedCloudInstanceUrl(nextInstanceUrl)) {
        setSelectedMode("cloud");
        setSelfHostedDraft({ instanceUrl: "", token: "" });
      }
      setFeedback({ message: t("settingsSaved"), kind: "success" });
      setDiagnostics(await getDiagnosticInfo(next));
    } catch (error) {
      setFeedback({ message: error instanceof Error ? error.message : t("settingsSaveFailed"), kind: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function disconnect(source: ConnectionMode) {
    if (busy || !ready) return;
    setBusy(true);
    try {
      const next: ExtensionSettings = { ...savedSettings, instanceUrl: "", token: "", notebookId: "" };
      await saveSettings(next);
      setSavedSettings(next);
      setSelfHostedDraft({ instanceUrl: "", token: "" });
      setNotebooks([]);
      setNotebooksInstanceUrl("");
      setFeedback({
        message: t(source === "cloud" ? "cloudDisconnected" : "instanceDisconnected"),
        kind: "success",
      });
      setDiagnostics(await getDiagnosticInfo(next));
    } catch (error) {
      setFeedback({ message: error instanceof Error ? error.message : t("settingsSaveFailed"), kind: "error" });
    } finally {
      setBusy(false);
    }
  }

  async function updatePreference<K extends "notebookId" | "defaultCaptureMode">(key: K, value: ExtensionSettings[K]) {
    if (!ready) return;
    const next: ExtensionSettings = { ...savedSettings, [key]: value };
    setSavedSettings(next);
    try {
      await saveSettings(next);
      setPrefFeedback({ message: t("settingsSaved"), kind: "success" });
    } catch (error) {
      setPrefFeedback({ message: error instanceof Error ? error.message : t("settingsSaveFailed"), kind: "error" });
    }
  }

  async function copy() {
    setCopyBusy(true);
    try {
      const info = await getDiagnosticInfo(savedSettings);
      await navigator.clipboard.writeText(diagnosticText(info));
      setDiagnostics(info);
      setCopyFeedback({ message: t("diagnosticsCopied"), kind: "success" });
    } catch {
      setCopyFeedback({ message: t("diagnosticsCopyFailed"), kind: "error" });
    } finally {
      setCopyBusy(false);
    }
  }

  const oauthLabelStyle = oauthLabelWidth ? { minWidth: `${oauthLabelWidth}px` } : undefined;
  const tabClass = (mode: ConnectionMode) =>
    `flex h-9 items-center justify-center gap-1.5 rounded-md px-3 text-[13px] transition ${
      selectedMode === mode
        ? "bg-card font-semibold text-foreground shadow-[0_1px_2px_rgba(42,48,55,0.08)]"
        : "font-medium text-muted-foreground hover:text-foreground"
    }`;

  const activeBadgeClass = (mode: ConnectionMode) =>
    `shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground ${
      selectedMode === mode ? "bg-muted" : "bg-card/80 ring-1 ring-border/70"
    }`;

  return <main className="mx-auto max-w-[640px] px-6 py-8">
    <h1 className="text-[22px] font-semibold">{t("extensionName")}</h1>
    {modelOrigin && <section className="mt-4 rounded-xl border border-border bg-card p-4">
      <p className="mb-3 text-sm">{t("modelDirectPermission", modelOrigin)}</p>
      <Button disabled={modelAccess || modelBusy} onClick={() => {
        if (modelAccess || modelBusy) return;
        setModelBusy(true);
        void chrome.permissions.request({ origins: [modelOrigin] }).then((granted: boolean) => {
          setModelAccess(granted);
          setModelFeedback({ message: t(granted ? "modelDirectReady" : "modelDirectDenied"), kind: granted ? "success" : "error" });
        }).catch(() => setModelFeedback({ message: t("modelDirectDenied"), kind: "error" })).finally(() => setModelBusy(false));
      }}>{t("modelDirectAllow")}</Button>
      <Status {...modelFeedback} />
    </section>}

    <section aria-labelledby="connection-title" className="mt-6 rounded-xl border border-border bg-card p-4 sm:p-[22px]">
      <h2 id="connection-title" className="text-sm font-semibold text-foreground">{t("connectionTitle")}</h2>
      <div
        role="tablist"
        aria-label={t("connectionTitle")}
        className="mt-3 grid grid-cols-2 gap-1 rounded-lg bg-muted p-1"
      >
        <button
          id="tab-cloud"
          type="button"
          role="tab"
          aria-selected={selectedMode === "cloud"}
          aria-controls="panel-cloud"
          onClick={() => switchMode("cloud")}
          onKeyDown={event => handleTabKeyDown(event, "cloud")}
          className={tabClass("cloud")}
        >
          <Cloud aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{t("connectionModeCloud")}</span>
          {activeMode === "cloud" && (
            <span className={activeBadgeClass("cloud")}>
              {t("connectionModeActive")}
            </span>
          )}
        </button>
        <button
          id="tab-self-hosted"
          type="button"
          role="tab"
          aria-selected={selectedMode === "self-hosted"}
          aria-controls="panel-self-hosted"
          onClick={() => switchMode("self-hosted")}
          onKeyDown={event => handleTabKeyDown(event, "self-hosted")}
          className={tabClass("self-hosted")}
        >
          <Server aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="truncate">{t("connectionModeSelfHosted")}</span>
          {activeMode === "self-hosted" && (
            <span className={activeBadgeClass("self-hosted")}>
              {t("connectionModeActive")}
            </span>
          )}
        </button>
      </div>

      {selectedMode === "cloud" ? (
        <div id="panel-cloud" role="tabpanel" aria-labelledby="tab-cloud" className="mt-4">
          {connectedToCloud ? (
            <div className="rounded-lg border border-border bg-muted/50 px-3.5 py-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-[13px] font-semibold text-foreground">{t("cloudConnected")}</p>
                  <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{savedSettings.instanceUrl}</p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Button id="test" type="button" size="sm" variant="outline" disabled={!ready || busy} onClick={() => void testCloud()}>
                    {t("testConnection")}
                  </Button>
                  <Button id="disconnect-cloud" type="button" size="sm" variant="outline" disabled={!ready || busy} onClick={() => void disconnect("cloud")}>
                    {t("disconnectCloud")}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <>
              <p className="text-xs leading-5 text-muted-foreground">{t("quickSignInDescription")}</p>
              {activeMode === "self-hosted" && (
                <p className="mt-3 rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs leading-5 text-muted-foreground">
                  {t("switchToCloudHint")}
                </p>
              )}
              <div ref={oauthStackRef} className="mt-3.5 grid gap-2">
                {(
                  [
                    { id: "google" as const, label: t("continueWithGoogle"), icon: <GoogleIcon /> },
                    { id: "apple" as const, label: t("continueWithApple"), icon: <AppleIcon /> },
                    { id: "github" as const, label: t("continueWithGitHub"), icon: <GitHubIcon /> },
                  ]
                ).map(item => (
                  <button
                    key={item.id}
                    type="button"
                    disabled={!ready || busy}
                    onClick={() => void quickSignIn(item.id)}
                    className="flex h-10 w-full cursor-pointer items-center justify-center gap-2.5 rounded-lg border border-border bg-card px-4 text-sm font-medium text-foreground transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="inline-flex size-5 shrink-0 items-center justify-center">{item.icon}</span>
                    <span data-oauth-label style={oauthLabelStyle} className="whitespace-nowrap text-left">{item.label}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      ) : (
        <div id="panel-self-hosted" role="tabpanel" aria-labelledby="tab-self-hosted" className="mt-4">
          <p className="text-xs leading-5 text-muted-foreground">{t("selfHostedDescription")}</p>
          {activeMode === "cloud" && (
            <p className="mt-3 rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs leading-5 text-muted-foreground">
              {t("switchToSelfHostedHint")}
            </p>
          )}
          <form id="settings-form" onSubmit={event => void saveSelfHosted(event)} className="mt-4">
            <fieldset disabled={!ready || busy} className="space-y-4">
              <label className="grid gap-2 text-[13px] font-semibold" htmlFor="instance-url">
                {t("instanceAddress")}
                <Input
                  id="instance-url"
                  type="url"
                  placeholder="https://notes.example.com"
                  required
                  value={selfHostedDraft.instanceUrl}
                  onChange={event => setSelfHostedDraft(current => ({ ...current, instanceUrl: event.target.value }))}
                />
              </label>
              <label className="grid gap-2 text-[13px] font-semibold" htmlFor="token">
                API Token
                <Input
                  id="token"
                  type="password"
                  placeholder={t("tokenPlaceholder")}
                  required
                  value={selfHostedDraft.token}
                  onChange={event => setSelfHostedDraft(current => ({ ...current, token: event.target.value }))}
                />
              </label>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div>
                  {activeMode === "self-hosted" && (
                    <Button
                      id="disconnect-self-hosted"
                      type="button"
                      variant="ghost"
                      className="h-auto min-h-9 whitespace-normal"
                      onClick={() => void disconnect("self-hosted")}
                    >
                      {t("disconnectInstance")}
                    </Button>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button id="test" type="button" className="h-auto min-h-9 whitespace-normal" variant="outline" onClick={() => void testSelfHosted()}>
                    {t("testConnection")}
                  </Button>
                  <Button id="save" type="submit" className="h-auto min-h-9 whitespace-normal">
                    {t(activeMode === "cloud" ? "switchAndSave" : "saveSettings")}
                  </Button>
                </div>
              </div>
            </fieldset>
          </form>
        </div>
      )}
      <Status {...feedback} busy={busy} />
    </section>

    <section aria-labelledby="preferences-title" className="mt-4 rounded-xl border border-border bg-card p-4 sm:p-[22px]">
      <h2 id="preferences-title" className="text-sm font-semibold text-foreground">{t("preferencesTitle")}</h2>
      <fieldset disabled={!ready || busy} className="mt-4 space-y-4">
        <label className="grid gap-2 text-[13px] font-semibold" htmlFor="notebook-id">
          {t("defaultNotebook")}
          <select
            id="notebook-id"
            className={selectStyle}
            value={savedSettings.notebookId}
            onChange={event => void updatePreference("notebookId", event.target.value)}
          >
            <option value="">{t("autoFirstNotebook")}</option>
            {savedSettings.notebookId && !notebooks.some(book => book.id === savedSettings.notebookId) && (
              <option value={savedSettings.notebookId}>{t("defaultNotebook")}</option>
            )}
            {notebooks.map(book => <option key={book.id} value={book.id}>{book.name}</option>)}
          </select>
        </label>
        <label className="grid gap-2 text-[13px] font-semibold" htmlFor="capture-mode">
          {t("defaultCaptureMode")}
          <select
            id="capture-mode"
            className={selectStyle}
            value={savedSettings.defaultCaptureMode}
            onChange={event => void updatePreference("defaultCaptureMode", event.target.value as ExtensionSettings["defaultCaptureMode"])}
          >
            <option value="clip">{t("saveCurrentPage")}</option>
            <option value="bookmark">{t("saveBookmark")}</option>
          </select>
        </label>
      </fieldset>
      <Status {...prefFeedback} id="preferences-status" />
    </section>

    <section aria-labelledby="platforms-title" className="mt-6">
      <h2 id="platforms-title" className="text-base font-semibold">{t("adaptedPlatformsTitle")}</h2>
      {platformGroups.map(group => <section key={group.title} aria-labelledby={group.title} className="mt-[18px]">
        <h3 id={group.title} className="mb-2 text-[13px] font-semibold">{t(group.title)}</h3>
        <ul className="grid grid-cols-2 gap-x-3 gap-y-2.5 min-[400px]:grid-cols-3 min-[540px]:grid-cols-4">
          {group.platforms.map(platform => <li key={platform.icon} className="flex min-h-7 min-w-0 items-center gap-2 text-xs"><img src={platform.icon} width={18} height={18} alt="" className="size-[18px] shrink-0 object-contain" /><span className="break-words">{"key" in platform ? t(platform.key) : platform.name}</span></li>)}
        </ul>
      </section>)}
    </section>
    <section aria-labelledby="diagnostics-title" className="mt-6 border-t border-border pt-5">
      <h2 id="diagnostics-title" className="text-base font-semibold">{t("diagnosticsTitle")}</h2>
      <p className="mt-2 mb-3 text-xs text-muted-foreground">{t("extensionVersion")} <span id="extension-version-summary" className="ms-2 font-mono text-foreground">{diagnostics?.extensionVersion ?? "—"}</span></p>
      <details className="group">
        <summary className="flex cursor-pointer list-none items-center justify-between rounded-lg border border-border bg-card px-3 py-2.5 text-[13px] hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 [&::-webkit-details-marker]:hidden"><span>{t("viewDiagnostics")}</span><ChevronRight aria-hidden="true" className="size-4 group-open:rotate-90" /></summary>
        <p className="mt-3 text-xs leading-5 text-muted-foreground">{t("diagnosticsDescription")}</p>
        <dl className="mt-4 overflow-hidden rounded-lg border border-border bg-card">
          {diagnosticFields.map(([label, key]) => <div key={key} className="grid grid-cols-[minmax(0,.8fr)_minmax(0,1.2fr)] gap-3 border-b border-border/60 px-3 py-2 text-xs last:border-0"><dt className="text-muted-foreground">{t(label)}</dt><dd className="break-all font-mono">{diagnostics?.[key] ?? "—"}</dd></div>)}
        </dl>
        <div className="mt-3 flex flex-wrap items-center gap-2"><Button id="copy-diagnostics" type="button" variant="outline" disabled={copyBusy || !ready} onClick={() => void copy()}>{t("copyDiagnostics")}</Button><Status {...copyFeedback} id="copy-status" /></div>
      </details>
    </section>
    <footer className="mt-5 flex flex-wrap gap-1.5 text-xs text-muted-foreground">
      {[
        ["agplLicense", "https://github.com/tianma-if/edgeever/blob/main/LICENSE"],
        ["projectAndSource", "https://github.com/tianma-if/edgeever"],
        ["reportIssue", "https://github.com/tianma-if/edgeever/issues"],
        ["privacyPolicy", "https://edgeever.org/privacy"],
      ].map(([label, url], index) => <span key={label} className="flex gap-1.5">{index > 0 && <span aria-hidden="true">·</span>}<a href={url} target="_blank" rel="noopener noreferrer" className="underline hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2">{t(label)}</a></span>)}
    </footer>
  </main>;
}
