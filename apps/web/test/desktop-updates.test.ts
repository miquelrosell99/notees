import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const checkMock = vi.fn();
const askMock = vi.fn();
const relaunchMock = vi.fn();
const downloadAndInstallMock = vi.fn();

vi.mock("@tauri-apps/plugin-updater", () => ({ check: checkMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: askMock }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: relaunchMock }));

import { checkDesktopUpdates } from "../src/ui/app/desktop-updates.js";

describe("checkDesktopUpdates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI__;
  });

  it("is a no-op outside the Tauri webview", async () => {
    await checkDesktopUpdates();
    expect(checkMock).not.toHaveBeenCalled();
  });

  it("does nothing when no update is available", async () => {
    (window as unknown as Record<string, unknown>).__TAURI__ = {};
    checkMock.mockResolvedValue(null);
    await checkDesktopUpdates();
    expect(checkMock).toHaveBeenCalledOnce();
    expect(askMock).not.toHaveBeenCalled();
  });

  it("prompts, installs, and relaunches when the user accepts", async () => {
    (window as unknown as Record<string, unknown>).__TAURI__ = {};
    checkMock.mockResolvedValue({
      version: "4.7.0",
      currentVersion: "4.6.0",
      downloadAndInstall: downloadAndInstallMock,
    });
    askMock.mockResolvedValue(true);
    await checkDesktopUpdates();
    expect(askMock).toHaveBeenCalledOnce();
    expect(downloadAndInstallMock).toHaveBeenCalledOnce();
    expect(relaunchMock).toHaveBeenCalledOnce();
  });

  it("leaves the install alone when the user declines", async () => {
    (window as unknown as Record<string, unknown>).__TAURI__ = {};
    checkMock.mockResolvedValue({
      version: "4.7.0",
      currentVersion: "4.6.0",
      downloadAndInstall: downloadAndInstallMock,
    });
    askMock.mockResolvedValue(false);
    await checkDesktopUpdates();
    expect(downloadAndInstallMock).not.toHaveBeenCalled();
    expect(relaunchMock).not.toHaveBeenCalled();
  });

  it("swallows failures (offline, no release, unsigned dev build)", async () => {
    (window as unknown as Record<string, unknown>).__TAURI__ = {};
    checkMock.mockRejectedValue(new Error("network unreachable"));
    await expect(checkDesktopUpdates()).resolves.toBeUndefined();
  });
});
