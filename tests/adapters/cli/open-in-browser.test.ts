import { test } from "node:test";
import assert from "node:assert/strict";
import { canOpenBrowser, openCommand, openInBrowser } from "../../../src/adapters/driving/cli/open-in-browser.ts";

const URL_ = "https://www.inbots.co/cli";

test("the command for darwin, linux and win32", () => {
  assert.deepEqual(openCommand("darwin", URL_), ["open", URL_]);
  assert.deepEqual(openCommand("linux", URL_), ["xdg-open", URL_]);
  assert.deepEqual(openCommand("win32", URL_), ["rundll32", "url.dll,FileProtocolHandler", URL_]);
});

test("a missing command doesn't crash the process", async () => {
  // An empty PATH makes xdg-open missing on every OS.
  const path = process.env.PATH;
  process.env.PATH = "";
  try {
    assert.equal(openInBrowser(URL_, "linux"), true); // it tried
    await new Promise((resolve) => setTimeout(resolve, 50)); // the spawn error arrives, and is swallowed
  } finally {
    process.env.PATH = path;
  }
});

test("a non-https URL, or http outside localhost, is never opened", () => {
  for (const url of ["http://www.inbots.co/cli", "file:///etc/passwd", "javascript:alert(1)", "inbots://x", "not a url"]) {
    assert.equal(openInBrowser(url, "darwin"), false, url);
  }
});

test("canOpenBrowser is false for SSH_CONNECTION, CI, no TTY, and Linux without a display", () => {
  assert.equal(canOpenBrowser({}, true, "darwin"), true);
  assert.equal(canOpenBrowser({ DISPLAY: ":0" }, true, "linux"), true);
  assert.equal(canOpenBrowser({ WAYLAND_DISPLAY: "wayland-0" }, true, "linux"), true);
  assert.equal(canOpenBrowser({ SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 22" }, true, "darwin"), false);
  assert.equal(canOpenBrowser({ CI: "true" }, true, "win32"), false);
  assert.equal(canOpenBrowser({}, false, "darwin"), false);
  assert.equal(canOpenBrowser({}, true, "linux"), false);
});
