import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

test("workspace defaults use current tabs without toggling the selected tab closed", () => {
  const source = readFileSync("client/workspace.js", "utf8");
  const workspaceData = {settings: {detail: "brief"}};
  const selected = [];
  const questionView = {querySelector(selector) {
    const name = selector.match(/data-tab="(.*?)"/)[1];
    return {name, getAttribute: () => String(selected.at(-1) === name)};
  }};
  const apply = runInNewContext(source.slice(source.indexOf("function applyWorkspaceDetail"), source.indexOf("function addControls")) + "\napplyWorkspaceDetail",
    {workspaceData, questionView, selectQuestionTab: tab => selected.push(tab.name)});
  for (const detail of ["brief", "context", "deep", "brief"]) {
    workspaceData.settings.detail = detail;
    apply();
    apply();
  }
  assert.deepEqual(selected, ["relationships", "context", "deep", "relationships"]);
});
