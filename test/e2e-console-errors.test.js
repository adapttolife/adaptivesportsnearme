import test from "node:test";
import assert from "node:assert/strict";
import { isAllowedConsoleError } from "../e2e/helpers/console-errors.mjs";

function consoleMessage(text, url = "") {
  return {
    text: () => text,
    location: () => ({ url }),
  };
}

test("E2E ignores UserWay-originated console errors, including its widget 403", () => {
  assert.equal(
    isAllowedConsoleError(
      consoleMessage(
        "Failed to load resource: the server responded with a status of 403 ()",
        "https://cdn.userway.org/widget.js",
      ),
    ),
    true,
  );
  assert.equal(
    isAllowedConsoleError(
      consoleMessage("UserWay widget error", "https://userway.org/widget.js"),
    ),
    true,
  );
});

test("E2E still reports unrelated 403s and lookalike UserWay domains", () => {
  assert.equal(
    isAllowedConsoleError(
      consoleMessage(
        "Failed to load resource: the server responded with a status of 403 ()",
        "https://api.example.org/private",
      ),
    ),
    false,
  );
  assert.equal(
    isAllowedConsoleError(
      consoleMessage("Widget error", "https://cdn.userway.org.evil.test/widget.js"),
    ),
    false,
  );
});
