// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { TerminalHost } from "./TerminalHost";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The docked terminal (2026-12-30): the renderer half only. xterm and the
 * Tauri bridge are mocked here; the PTY itself is tested in
 * src-tauri/src/terminal.rs (the child must see a tty).
 */

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  handlers: new Map<string, (event: { payload: unknown }) => void>(),
}));

const termState = vi.hoisted(() => ({
  instances: [] as Array<{
    written: unknown[];
    disposed: boolean;
    options: Record<string, unknown>;
    dataHandler?: (data: string) => void;
  }>,
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: mocks.listen.mockImplementation(async (name: string, cb: (e: { payload: unknown }) => void) => {
    mocks.handlers.set(name, cb);
    return () => mocks.handlers.delete(name);
  }),
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    private state: { written: unknown[]; disposed: boolean; options: Record<string, unknown> } = {
      written: [],
      disposed: false,
      options: this.options,
    };
    constructor(options: Record<string, unknown>) {
      this.options = options;
      this.state.options = options;
      termState.instances.push(this.state as never);
    }
    loadAddon() {}
    open() {}
    focus() {}
    onData(cb: (data: string) => void) {
      (this.state as unknown as { dataHandler?: (data: string) => void }).dataHandler = cb;
    }
    onResize() {}
    attachCustomKeyEventHandler() {}
    write(data: unknown) {
      this.state.written.push(data);
    }
    hasSelection() {
      return false;
    }
    getSelection() {
      return "";
    }
    dispose() {
      this.state.disposed = true;
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("../../services/settingsStore", () => ({
  getSettingsStore: async () => ({
    get: async () => null,
    set: async () => {},
  }),
}));

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  mocks.invoke.mockReset().mockResolvedValue(undefined);
  mocks.handlers.clear();
  termState.instances.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  try {
    act(() => root.unmount());
  } catch {
    /* the unmount test already unmounted this root */
  }
  container.remove();
  vi.unstubAllGlobals();
});

async function renderHost() {
  await act(async () => {
    root.render(<TerminalHost cwd="/tmp/vault" onClose={() => {}} />);
  });
  // the effect's async IIFE: listen x2, then terminal_open
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("TerminalHost", () => {
  it("opens a PTY in the vault folder with the terminal's own geometry", async () => {
    await renderHost();
    const call = mocks.invoke.mock.calls.find((c) => c[0] === "terminal_open");
    expect(call).toBeTruthy();
    expect(call![1]).toMatchObject({ cols: 80, rows: 24, cwd: "/tmp/vault" });
    expect(typeof (call![1] as { id: string }).id).toBe("string");
  });

  it("writes streamed bytes into the terminal, and shows the exit", async () => {
    await renderHost();
    const id = (mocks.invoke.mock.calls.find((c) => c[0] === "terminal_open")![1] as { id: string }).id;
    const term = termState.instances[0];

    await act(async () => {
      mocks.handlers.get("terminal-data")!({ payload: { id, data: btoa("hi") } });
    });
    expect(term.written.length).toBe(1);
    expect(Array.from(term.written[0] as Uint8Array)).toEqual([104, 105]);

    await act(async () => {
      mocks.handlers.get("terminal-exit")!({ payload: { id, code: 0 } });
    });
    expect(container.textContent).toContain("The shell has exited (0).");
  });

  it("closes the session when the panel unmounts", async () => {
    await renderHost();
    const id = (mocks.invoke.mock.calls.find((c) => c[0] === "terminal_open")![1] as { id: string }).id;
    await act(async () => root.unmount());
    expect(mocks.invoke).toHaveBeenCalledWith("terminal_close", { id });
  });
});
