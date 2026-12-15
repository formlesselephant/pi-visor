import assert from "node:assert/strict";
import { homedir } from "node:os";
import { test } from "node:test";
import { compactPath, formatToolDisplayName, toolArgSummary } from "../src/tool-args.js";

test("new tool summaries use the real session argument fields", () => {
  assert.equal(toolArgSummary("powershell", { command: "Get-ChildItem", timeout: 10 }), "Get-ChildItem");
  assert.equal(toolArgSummary("codemode", { code: "const x = 1;\n\n  text(x);" }), "const x = 1; …");
  assert.equal(toolArgSummary("TaskCreate", { subject: "Add tests", description: "Details", activeForm: "Adding tests" }), "Add tests");
  assert.equal(toolArgSummary("TaskUpdate", { taskId: "1", status: "in_progress", activeForm: "Adding tests" }), "1 in_progress");
  assert.equal(toolArgSummary("TaskUpdate", { taskId: "1", subject: "New title" }), "1 New title");
  assert.equal(toolArgSummary("TaskList", {}), "");
  assert.equal(toolArgSummary("google_search", { query: "Pi tool rendering", thinking: true }), '"Pi tool rendering"');
  assert.equal(toolArgSummary("web_enable", {}), "");
});

test("new summaries tolerate missing fields and remain bounded", () => {
  for (const name of ["powershell", "codemode", "TaskCreate", "TaskUpdate", "TaskList", "google_search", "web_enable"]) {
    assert.equal(toolArgSummary(name, {}), "");
  }
  assert.equal(toolArgSummary("codemode", { code: "x".repeat(200) }).length, 96);
  assert.equal(toolArgSummary("TaskCreate", { subject: "x".repeat(200) }).length, 60);
  assert.equal(toolArgSummary("google_search", { query: "x".repeat(200) }).length, 52);
});

test("PascalCase tool display names, compactPath, and generic arg key fallback", () => {
  assert.equal(formatToolDisplayName("bash"), "Bash");
  assert.equal(formatToolDisplayName("read"), "Read");
  assert.equal(formatToolDisplayName("web_search"), "WebSearch");
  assert.equal(formatToolDisplayName("ask_user_question"), "AskUser");
  assert.equal(formatToolDisplayName("mcp_custom"), "mcp_custom");
  assert.equal(toolArgSummary("ask_user_question", { questions: [{ header: "Theme" }, { header: "Startup" }] }), "Theme · Startup");
  assert.equal(toolArgSummary("fetch_content", { urls: ["https://example.com/a", "https://example.com/b", "https://example.com/c"] }), "https://example.com/a (+2)");
  assert.equal(compactPath(`${homedir()}/projects/app/src/index.ts`), "~/projects/app/src/index.ts");
  assert.ok(compactPath("/Users/someone/very/deep/nested/folder/structure/file.ts", 28).endsWith("/file.ts"));
  assert.equal(toolArgSummary("future_tool", { one: 1, two: false }), "2 args");
  assert.equal(toolArgSummary("future_tool", { path: `${homedir()}/notes.md` }), "~/notes.md");
  assert.equal(toolArgSummary("future_tool", {}), "");
});
