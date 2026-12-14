import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { getVersion } from "@tauri-apps/api/app";
import { useEnvironmentStore } from "@/stores/environment-store";
import { useCollectionStore } from "@/stores/collection-store";
import { useMockStore } from "@/stores/mock-store";
import { useMonitorStore } from "@/stores/monitor-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useConsoleStore } from "@/stores/console-store";
import { useActiveTab } from "@/stores/tab-store";
import { responseStatusTone } from "@/styles/tokens";
import { Globe, FolderOpen, Server, Activity, Columns2, Rows2, LayoutList, Terminal, ScrollText, Zap } from "lucide-react";
import type { AppSettings } from "@apiark/types";

interface StatusBarProps {
  onToggleTerminal?: () => void;
  terminalOpen?: boolean;
}

const RESPONSE_TONE_TEXT = {
  info: "text-[var(--color-accent)]",
  success: "text-[var(--color-success)]",
  warning: "text-[var(--color-warning)]",
  error: "text-[var(--color-error)]",
} as const;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function StatusBar({ onToggleTerminal, terminalOpen }: StatusBarProps) {
  const { t } = useTranslation();
  const [appVersion, setAppVersion] = useState("");
  useEffect(() => { getVersion().then(setAppVersion); }, []);
  const activeEnv = useEnvironmentStore((s) => s.activeEnvironmentName);
  const collections = useCollectionStore((s) => s.collections);
  const mockServers = useMockStore((s) => s.servers);
  const monitors = useMonitorStore((s) => s.monitors);
  const layout = useSettingsStore((s) => s.settings.layout);
  const updateSettings = useSettingsStore((s) => s.updateSettings);
  const consoleEntries = useConsoleStore((s) => s.entries);
  const consoleOpen = useConsoleStore((s) => s.open);
  const toggleConsole = useConsoleStore((s) => s.toggle);
  const activeTab = useActiveTab();
  const hasErrors = consoleEntries.some((e) => e.level === "error");
  const response = activeTab?.response ?? null;

  const runningMocks = mockServers.filter((s) => s.running).length;
  const activeMonitors = monitors.filter((m) => m.enabled).length;

  const toggleLayout = () => {
    const order: AppSettings["layout"][] = ["horizontal", "vertical", "tabbed"];
    const next = order[(order.indexOf(layout) + 1) % order.length];
    updateSettings({ layout: next });
  };

  return (
    <div className="flex h-9 shrink-0 items-center border-t border-[var(--color-border)] bg-[var(--color-activity-bar)] px-3 text-[13px]">
      {/* Left side */}
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex items-center gap-1.5 rounded-full bg-[var(--color-success)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--color-success)]">
          <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
          Local mode
        </span>
        {activeEnv && (
          <span className="flex items-center gap-1 rounded-full bg-[var(--color-elevated)] px-2 py-0.5 text-[11px] text-[var(--color-text-secondary)]">
            <Globe className="h-3 w-3" />
            {activeEnv}
          </span>
        )}
        {collections.length > 0 && (
          <span className="flex items-center gap-1 rounded-full bg-[var(--color-elevated)] px-2 py-0.5 text-[11px] text-[var(--color-text-muted)]">
            <FolderOpen className="h-3 w-3" />
            {collections.length} collection{collections.length !== 1 ? "s" : ""}
          </span>
        )}
        {runningMocks > 0 && (
          <span className="flex items-center gap-1 text-[11px] text-[var(--color-success)]">
            <Server className="h-3 w-3" />
            {runningMocks} mock{runningMocks !== 1 ? "s" : ""}
          </span>
        )}
        {activeMonitors > 0 && (
          <span className="flex items-center gap-1 text-[11px] text-[var(--color-success)]">
            <Activity className="h-3 w-3" />
            {activeMonitors} monitor{activeMonitors !== 1 ? "s" : ""}
          </span>
        )}
        {response && (
          <span className="flex items-center gap-1 text-[11px] text-[var(--color-text-muted)]">
            <Zap className={`h-3 w-3 ${RESPONSE_TONE_TEXT[responseStatusTone(response.status)]}`} />
            <strong className={RESPONSE_TONE_TEXT[responseStatusTone(response.status)]}>{response.status}</strong>
            <span>· {response.timeMs}ms</span>
            <span>· {formatSize(response.sizeBytes)}</span>
          </span>
        )}
      </div>

      <div className="flex-1" />

      {/* Right side */}
      <div className="flex items-center gap-2">
        {/* Console toggle */}
        <button
          onClick={toggleConsole}
          className={`flex items-center gap-1 rounded px-2 py-1 transition-colors ${
            consoleOpen
              ? "bg-[var(--color-accent)]/20 text-[var(--color-accent)]"
              : "text-[var(--color-text-dimmed)] hover:text-[var(--color-text-secondary)]"
          }`}
          title={t("commandPalette.toggleConsole")}
        >
          <ScrollText className="h-4 w-4" />
          {consoleEntries.length > 0 && (
            <span className={`text-[11px] font-bold ${hasErrors ? "text-[var(--color-error)]" : ""}`}>
              {consoleEntries.length}
            </span>
          )}
        </button>

        {/* Terminal toggle */}
        {onToggleTerminal && (
          <button
            onClick={onToggleTerminal}
            className={`flex items-center gap-1 rounded px-2 py-1 transition-colors ${
              terminalOpen
                ? "bg-[var(--color-accent)]/20 text-[var(--color-accent)]"
                : "text-[var(--color-text-dimmed)] hover:text-[var(--color-text-secondary)]"
            }`}
            title="Toggle Terminal (Ctrl+`)"
          >
            <Terminal className="h-4 w-4" />
          </button>
        )}

        {/* Layout toggle */}
        <button
          onClick={toggleLayout}
          className="flex items-center gap-1 text-[var(--color-text-dimmed)] transition-colors hover:text-[var(--color-text-secondary)]"
          title={
            layout === "horizontal"
              ? "Switch to stacked layout"
              : layout === "vertical"
                ? "Switch to tabbed layout"
                : "Switch to side-by-side layout"
          }
        >
          {layout === "horizontal" ? (
            <Columns2 className="h-4 w-4" />
          ) : layout === "vertical" ? (
            <Rows2 className="h-4 w-4" />
          ) : (
            <LayoutList className="h-4 w-4" />
          )}
        </button>

        <span className="rounded-md border border-[var(--color-border)] px-1.5 py-0.5 text-[11px] text-[var(--color-text-dimmed)]">
          ApiArk v{appVersion}
        </span>
      </div>
    </div>
  );
}
