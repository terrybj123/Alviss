import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Button, ICON, IconButton } from "@plainva/ui";
import { getSettingsStore } from "../../services/settingsStore";

/**
 * The terminal, docked exactly where the chat docks (2026-12-30).
 *
 * It is a real shell on a real PTY (src-tauri/src/terminal.rs): `claude`,
 * `opencode` and every other TUI need a terminal, not a pipe. xterm.js is the
 * emulator; this file only mounts it, forwards bytes and buttons.
 *
 * The font-size choice is its own (`alviss.terminal.font`) but the three steps
 * are the chat's FONT_STEPS — same mono font, same colours, same padding.
 */
const FONT_KEY = "alviss.terminal.font";
/** Same scale as ChatPanel's FONT_STEPS: small / default / large. */
const FONT_STEPS = ["var(--text-sm)", "var(--text-ui)", "var(--text-md)"] as const;

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Resolve one of the FONT_STEPS tokens (`var(--text-sm)`) to the px xterm wants. */
function fontPx(step: number): number {
  const probe = document.createElement("span");
  probe.style.cssText = `position:absolute;visibility:hidden;font-size:${FONT_STEPS[step] ?? FONT_STEPS[0]}`;
  document.body.appendChild(probe);
  const px = parseFloat(getComputedStyle(probe).fontSize);
  probe.remove();
  return Number.isFinite(px) ? px : 12;
}

/** The chat's surface colours, read off the same tokens the rest of the app uses. */
function terminalTheme() {
  return {
    background: cssVar("--bg-secondary"),
    foreground: cssVar("--text-main"),
    cursor: cssVar("--text-main"),
    cursorAccent: cssVar("--bg-secondary"),
    selectionBackground: cssVar("--accent-container"),
  };
}

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

interface TerminalEvent {
  id: string;
  data: string;
}

interface ExitEvent {
  id: string;
  code: number | null;
}

export interface TerminalHostProps {
  /** The vault root: the shell starts here. Null before a vault is open. */
  cwd: string | null;
  onClose(): void;
}

export function TerminalHost({ cwd, onClose }: TerminalHostProps) {
  const { t } = useTranslation();
  const [fontStep, setFontStep] = useState(0);
  const [generation, setGeneration] = useState(0);
  /** undefined = running, null = exited without a code, number = exit code. */
  const [exitCode, setExitCode] = useState<number | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const fontStepRef = useRef(0);

  useEffect(() => {
    fontStepRef.current = fontStep;
  }, [fontStep]);

  useEffect(() => {
    let cancelled = false;
    void getSettingsStore()
      .then((store) => store.get<number>(FONT_KEY))
      .then((saved) => {
        if (!cancelled && typeof saved === "number" && saved >= 0 && saved < FONT_STEPS.length) setFontStep(saved);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  /// The terminal (and its PTY) lives for one generation; restart bumps it.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    setExitCode(undefined);
    setError(null);

    const id = `terminal-${crypto.randomUUID()}`;
    const term = new Terminal({
      fontSize: fontPx(fontStepRef.current),
      fontFamily: cssVar("--font-mono"),
      theme: terminalTheme(),
      cursorBlink: true,
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;

    let ready = false;
    let disposed = false;
    const stops: Array<() => void> = [];

    term.onData((data) => {
      if (ready && !disposed) void invoke("terminal_write", { id, data }).catch(() => {});
    });
    term.onResize(({ cols, rows }) => {
      if (ready && !disposed) void invoke("terminal_resize", { id, cols, rows }).catch(() => {});
    });

    // ⌘C copies the selection, as in Terminal.app; Ctrl+C still reaches the shell.
    term.attachCustomKeyEventHandler((event) => {
      if (event.type === "keydown" && event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "c" && term.hasSelection()) {
        void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
        return false;
      }
      return true;
    });

    const resizeObserver = new ResizeObserver(() => {
      if (!disposed) fit.fit();
    });
    resizeObserver.observe(host);

    // Theme changes rewrite data-theme on <html>; follow them without a reload.
    const themeObserver = new MutationObserver(() => {
      term.options.theme = terminalTheme();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-theme-name", "data-theme-variant", "style"],
    });

    void (async () => {
      try {
        const unlistenData = await listen<TerminalEvent>("terminal-data", (event) => {
          if (event.payload.id === id) term.write(decodeBase64(event.payload.data));
        });
        const unlistenExit = await listen<ExitEvent>("terminal-exit", (event) => {
          if (event.payload.id !== id) return;
          ready = false;
          setExitCode(event.payload.code ?? null);
        });
        if (disposed) {
          unlistenData();
          unlistenExit();
          return;
        }
        stops.push(unlistenData, unlistenExit);

        await invoke("terminal_open", { id, cols: term.cols, rows: term.rows, cwd: cwd ?? "" });
        if (disposed) {
          void invoke("terminal_close", { id }).catch(() => {});
          return;
        }
        ready = true;
        term.focus();
      } catch (err) {
        if (!disposed) setError(String(err));
      }
    })();

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      themeObserver.disconnect();
      for (const stop of stops) stop();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      void invoke("terminal_close", { id }).catch(() => {});
    };
  }, [generation, cwd]);

  // Font size is remembered separately from the chat, but applies to this terminal.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontPx(fontStep);
    fitRef.current?.fit();
  }, [fontStep]);

  const cycleFontSize = () => {
    const next = (fontStep + 1) % FONT_STEPS.length;
    setFontStep(next);
    void getSettingsStore()
      .then((store) => store.set(FONT_KEY, next))
      .catch(() => {});
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", padding: "var(--space-2) var(--space-3)", borderBottom: "1px solid var(--border-color-light)", flexShrink: 0 }}>
        <strong style={{ fontSize: "var(--text-md)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {t("terminal.title")}
        </strong>
        <span style={{ marginInlineStart: "auto", flexShrink: 0, display: "flex", alignItems: "center", gap: "var(--space-1)" }}>
          <IconButton label={t("ai.textSize")} onClick={cycleFontSize} data-testid="terminal-text-size">
            <span style={{ fontSize: FONT_STEPS[fontStep] }}>A</span>
          </IconButton>
          <IconButton label={t("common.close")} onClick={onClose}>
            <X size={ICON.ui} />
          </IconButton>
        </span>
      </div>
      <div style={{ flex: 1, minHeight: 0, position: "relative", background: "var(--bg-secondary)" }}>
        <div ref={hostRef} data-testid="terminal-host" style={{ width: "100%", height: "100%", padding: "var(--space-2) var(--space-3)" }} />
        {exitCode !== undefined && (
          <div style={{ position: "absolute", inset: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: "var(--space-2)", background: "var(--bg-secondary)", padding: "var(--space-4)" }}>
            <span style={{ color: "var(--text-muted)", fontSize: "var(--text-sm)" }}>
              {t("terminal.exited", { code: exitCode ?? "?" })}
            </span>
            <Button size="sm" onClick={() => setGeneration((g) => g + 1)}>
              {t("terminal.restart")}
            </Button>
          </div>
        )}
        {error && (
          <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", padding: "var(--space-4)", background: "var(--bg-secondary)", color: "var(--text-muted)", fontSize: "var(--text-sm)" }}>
            {t("terminal.failed", { error })}
          </div>
        )}
      </div>
    </div>
  );
}
