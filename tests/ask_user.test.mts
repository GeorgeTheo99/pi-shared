import assert from "node:assert/strict";
import test from "node:test";

import askUser from "../extensions/ask-user/index.ts";

function registerAskUser() {
  let tool: any;
  askUser({
    registerTool(candidate: any) {
      tool = candidate;
    },
  } as any);
  assert.ok(tool, "ask_user should be registered");
  return tool;
}

test("ask_user forces sibling tool calls to execute sequentially", () => {
  const tool = registerAskUser();
  assert.equal(tool.executionMode, "sequential");
});

test("ask_user is declared to the model but not callable from codemode", () => {
  assert.equal(registerAskUser().exposure, "model-only");
});

test("ask_user forwards cancellation but ignores legacy selector timeouts", async () => {
  const tool = registerAskUser();
  const controller = new AbortController();
  let dialogOptions: any;

  const result = await tool.execute(
    "ask-user-test",
    {
      question: "How should the job be stored?",
      options: ["Memory", "JSON"],
      timeout_ms: 5_000,
    },
    controller.signal,
    () => undefined,
    {
      hasUI: true,
      abort() {
        controller.abort();
      },
      ui: {
        async select(_question: string, _options: string[], options: any) {
          dialogOptions = options;
          return "JSON";
        },
      },
    },
  );

  assert.equal(dialogOptions.signal, controller.signal);
  assert.ok(!("timeout" in dialogOptions));
  assert.equal(result.content[0].text, "User selected: 2. JSON");
});

function runAskUser(params: Record<string, unknown>, ui: Record<string, unknown>) {
  return registerAskUser().execute("ask-user-test", params, new AbortController().signal, () => undefined, {
    hasUI: true,
    abort() {},
    ui,
  });
}

test("ask_user never times out typed answers, including after a selection", async () => {
  const params = { question: "Result?", timeout_ms: 1 };
  const ui = {
    async select(_title: string, choices: string[]) {
      return choices.at(-1);
    },
    async input(_title: string, _placeholder: string, options: any) {
      assert.ok(options.signal instanceof AbortSignal);
      assert.ok(!("timeout" in options));
      return "Ready";
    },
  };
  for (const args of [params, { ...params, options: ["Not yet"], allow_custom: true }]) {
    const result = await runAskUser(args, ui);
    assert.equal(result.details.answer, "Ready");
  }
});

test("ask_user still aborts the agent loop on dismissal", async () => {
  const controller = new AbortController();
  const result = await registerAskUser().execute(
    "ask-user-test", { question: "Proceed?", options: ["Yes", "No"] }, controller.signal, () => undefined,
    { hasUI: true, abort: () => controller.abort(), ui: { select: async () => undefined } },
  );
  assert.ok(controller.signal.aborted);
  assert.equal(result.details.cancelled, true);
  assert.equal(result.details.answer, null);
});

test("ask_user shows the details the user has to act on in the selector", async () => {
  let shown = "";
  const result = await runAskUser(
    {
      question: "Did the sshd check pass?",
      details: "Run in Terminal:\nsudo sshd -t && echo OK\nExpected: OK",
      options: ["Yes", "No"],
    },
    {
      async select(title: string) {
        shown = title;
        return "Yes";
      },
    },
  );

  assert.equal(shown, "Did the sshd check pass?\n\nRun in Terminal:\nsudo sshd -t && echo OK\nExpected: OK");
  assert.equal(result.details.details, "Run in Terminal:\nsudo sshd -t && echo OK\nExpected: OK");
});

test("ask_user keeps the question and details on screen while a custom answer is typed", async () => {
  const titles: string[] = [];
  const ui = {
    async select(_title: string, options: string[]) {
      return options.at(-1);
    },
    async input(title: string) {
      titles.push(title);
      return "permission denied";
    },
  };

  await runAskUser({ question: "Result?", details: "sudo sshd -t", custom_prompt: "Paste the output" }, ui);
  await runAskUser(
    { question: "Result?", details: "sudo sshd -t", options: ["OK"], allow_custom: true, custom_prompt: "Paste the output" },
    ui,
  );

  assert.deepEqual(titles, Array(2).fill("Result?\n\nsudo sshd -t\n\nPaste the output"));
});

test("ask_user leaves the details in the transcript after the dialog closes", () => {
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const rendered = registerAskUser().renderCall(
    { question: "Did the sshd check pass?", details: "sudo sshd -t\nExpected: no output", options: ["Yes", "No"] },
    theme,
  );

  assert.equal(
    rendered.text,
    "ask_user Did the sshd check pass?\n  sudo sshd -t\n  Expected: no output\n  Options: 1. Yes, 2. No",
  );
});

test("ask_user refuses a dialog too long for the screen and points the model to a chat reply", async () => {
  let opened = false;
  const open = async () => {
    opened = true;
    return "Yes";
  };
  const longDetails = Array.from({ length: 20 }, (_, index) => `Step ${index + 1}: change something`).join("\n");

  for (const params of [
    { question: "Apply this plan?", details: longDetails, options: ["Yes", "No"] },
    { question: "Apply this plan?", details: "x".repeat(900), options: ["Yes", "No"] },
  ]) {
    const result = await runAskUser(params, { select: open, input: open });
    assert.equal(result.details.error, "question too long for a dialog");
    assert.match(result.content[0].text, /Reply "proceed"/);
  }
  assert.equal(opened, false);

  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
  const rendered = registerAskUser().renderCall({ question: "Apply this plan?", details: longDetails }, theme);
  assert.equal(rendered.text, "ask_user Apply this plan?\n  (too long for a dialog; not shown)");
});
