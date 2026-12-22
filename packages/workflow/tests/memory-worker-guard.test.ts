import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import memoryWorkerGuard from "../extensions/memory-worker-guard.ts";

async function temporaryDirectory(t: test.TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "hao-pi-memory-guard-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function createGuardHarness(t: test.TestContext, maximum?: number) {
  const root = await temporaryDirectory(t);
  const memoryRoot = join(root, ".pi", "agent", "memory");
  const detailsDir = join(memoryRoot, "A");
  const memoryFile = join(detailsDir, "MEMORY.md");
  const sessionFile = join(root, "main-session.jsonl");
  const detailFile = join(detailsDir, "server.md");
  const lockFile = join(detailsDir, ".worker.lock");
  await mkdir(detailsDir, { recursive: true });
  await writeFile(memoryFile, "索引：server.md\n服务端口 8443", "utf8");
  await writeFile(detailFile, "部署详情", "utf8");
  await writeFile(sessionFile, "session", "utf8");

  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      const current = handlers.get(event) ?? [];
      current.push(handler);
      handlers.set(event, current);
    },
  };
  memoryWorkerGuard(pi as any, {
    env: {
      PI_MEMORY_WORKER_SESSION_FILE: sessionFile,
      PI_MEMORY_WORKER_MAIN_FILE: memoryFile,
      PI_MEMORY_WORKER_DETAILS_DIR: detailsDir,
      PI_MEMORY_WORKER_LOCK_FILE: lockFile,
      ...(maximum === undefined ? {} : { PI_MEMORY_WORKER_MAX_CHARS: String(maximum) }),
    },
  });
  const call = handlers.get("tool_call")![0];
  const context = { cwd: detailsDir };
  return {
    root,
    memoryRoot,
    detailsDir,
    memoryFile,
    sessionFile,
    detailFile,
    lockFile,
    handlers,
    call,
    context,
  };
}

async function pathMissing(path: string): Promise<boolean> {
  try {
    await stat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function event(
  toolName: string,
  input: Record<string, unknown>,
  id = "call-1",
) {
  return { type: "tool_call", toolName, toolCallId: id, input };
}

test("guard permits the named session and the project Markdown tree", async (t) => {
  const harness = await createGuardHarness(t);
  const outside = join(harness.root, "project", "src", "secret.ts");
  const nestedDetail = join(harness.detailsDir, "ops", "deploy.md");
  await mkdir(join(harness.root, "project", "src"), { recursive: true });
  await mkdir(join(harness.detailsDir, "ops"), { recursive: true });
  await writeFile(outside, "outside", "utf8");
  await writeFile(nestedDetail, "nested", "utf8");

  assert.equal(
    await harness.call(event("read", { path: harness.sessionFile }), harness.context),
    undefined,
  );
  assert.equal(
    await harness.call(event("read", { path: harness.memoryFile }), harness.context),
    undefined,
  );
  assert.equal(
    await harness.call(event("read", { path: harness.detailFile }), harness.context),
    undefined,
  );
  assert.equal(
    await harness.call(event("grep", { path: harness.detailsDir, pattern: "部署" }), harness.context),
    undefined,
  );
  assert.equal(
    await harness.call(event("read", { path: nestedDetail }), harness.context),
    undefined,
  );
  assert.equal(
    await harness.call(event("grep", { path: join(harness.detailsDir, "ops"), pattern: "nested" }), harness.context),
    undefined,
  );
  assert.equal(
    (await harness.call(event("read", { path: outside }), harness.context)).block,
    true,
  );
  assert.equal(
    (await harness.call(event("grep", { pattern: "anything" }), harness.context)).block,
    true,
  );
  assert.equal(
    (await harness.call(event("bash", { command: "pwd" }), harness.context)).block,
    true,
  );
  for (const input of [{ action: "start", command: "pwd" }, { action: "start", terminalId: "term-1" }, { action: "list" }]) {
    assert.equal((await harness.call(event("monitor", input), harness.context)).block, true,
      "a file-only memory worker cannot acquire shell access through monitor");
  }
  assert.equal(
    (await harness.call(event("powershell", { command: "Get-Location" }), harness.context)).block,
    true,
  );
});

test("writing the memory file reports its character budget without a shell", async (t) => {
  const harness = await createGuardHarness(t);
  const result = await harness.handlers.get("tool_result")![0]({
    type: "tool_result",
    toolName: "write",
    toolCallId: "call-1",
    input: { path: harness.memoryFile },
    content: [{ type: "text", text: "written" }],
    isError: false,
  }, harness.context);

  const notice = result.content.at(-1).text as string;
  assert.match(notice, /\[记忆字数\]/);
  assert.match(notice, /未超出上限/);
});

test("an oversized memory file is reported as over budget", async (t) => {
  const harness = await createGuardHarness(t, 100);
  await writeFile(harness.memoryFile, "服".repeat(120), "utf8");
  const result = await harness.handlers.get("tool_result")![0]({
    type: "tool_result",
    toolName: "edit",
    toolCallId: "call-2",
    input: { path: harness.memoryFile },
    content: [{ type: "text", text: "edited" }],
    isError: false,
  }, harness.context);

  assert.match(result.content.at(-1).text as string, /已超出 20 字/);
});

test("results for other files are left untouched", async (t) => {
  const harness = await createGuardHarness(t);
  const result = await harness.handlers.get("tool_result")![0]({
    type: "tool_result",
    toolName: "write",
    toolCallId: "call-3",
    input: { path: harness.detailFile },
    content: [{ type: "text", text: "written" }],
    isError: false,
  }, harness.context);

  assert.equal(result, undefined);
});

test("guard applies only the project-folder boundary and Markdown file type", async (t) => {
  const harness = await createGuardHarness(t);

  assert.equal(
    await harness.call(event("write", {
      path: harness.memoryFile,
      content: "普通记忆正文，不要求索引首行",
    }), harness.context),
    undefined,
  );
  assert.equal(
    await harness.call(event("write", {
      path: harness.memoryFile,
      content: "长".repeat(1_100),
    }), harness.context),
    undefined,
  );
  assert.equal(
    await harness.call(event("write", {
      path: harness.memoryFile,
      content: "api_key=sk-example123456789012345",
    }), harness.context),
    undefined,
  );
  assert.equal(
    await harness.call(event("write", {
      path: join(harness.detailsDir, "nested", "server.md"),
      content: "nested",
    }), harness.context),
    undefined,
  );
  assert.equal(
    (await harness.call(event("write", {
      path: join(harness.detailsDir, "server.txt"),
      content: "text",
    }), harness.context)).block,
    true,
  );
  assert.equal(
    await harness.call(event("write", {
      path: join(harness.detailsDir, "deploy.md"),
      content: "部署详情",
    }), harness.context),
    undefined,
  );
  assert.equal(
    (await harness.call(event("write", {
      path: join(harness.detailsDir, "..", "B", "outside.md"),
      content: "outside",
    }), harness.context)).block,
    true,
  );
});

test("guard leaves edit content and exact-match validation to the existing edit tool", async (t) => {
  const harness = await createGuardHarness(t);

  assert.equal(
    await harness.call(event("edit", {
      path: harness.memoryFile,
      edits: [{ oldText: "服务端口 8443", newText: "服务端口 9443" }],
    }), harness.context),
    undefined,
  );
  assert.equal(
    await harness.call(event("edit", {
      path: harness.memoryFile,
      edits: [{
        oldText: "服务端口 8443",
        newText: "api_key=sk-example123456789012345",
      }],
    }), harness.context),
    undefined,
  );
  assert.equal(
    await harness.call(event("edit", {
      path: harness.memoryFile,
      edits: [{ oldText: "服务端口 8443", newText: "长".repeat(1_100) }],
    }), harness.context),
    undefined,
  );

  await writeFile(harness.detailFile, "重复 重复", "utf8");
  assert.equal(
    await harness.call(event("edit", {
      path: harness.detailFile,
      edits: [{ oldText: "重复", newText: "一次" }],
    }), harness.context),
    undefined,
  );
});

test("guard with missing configuration blocks every tool instead of failing open", async () => {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi = {
    on(eventName: string, handler: (...args: any[]) => any) {
      handlers.set(eventName, [...(handlers.get(eventName) ?? []), handler]);
    },
  };
  memoryWorkerGuard(pi as any, { env: {} });
  const result = await handlers.get("tool_call")![0](
    event("read", { path: "/tmp/file" }),
    { cwd: "/tmp" },
  );
  assert.equal(result.block, true);
  assert.match(result.reason, /缺少环境变量/);
});

test("guard leaves workspace lease release to the parent after completion bookkeeping", async (t) => {
  const harness = await createGuardHarness(t);
  const otherProjectLock = join(harness.memoryRoot, "B", ".worker.lock");
  await mkdir(join(harness.memoryRoot, "B"), { recursive: true });
  await writeFile(harness.lockFile, "A", "utf8");
  await writeFile(otherProjectLock, "B", "utf8");

  assert.equal(harness.handlers.has("session_shutdown"), false);

  assert.equal(await pathMissing(harness.lockFile), false);
  assert.equal(await pathMissing(otherProjectLock), false);
});

test("grep on the folder holding the only source session is narrowed to that session", async (t) => {
  // 21 of 24 guard blocks in a week of logs were exactly this call.
  const harness = await createGuardHarness(t);
  const input: Record<string, unknown> = { pattern: "部署", path: harness.root };
  const result = await harness.call(event("grep", input), harness.context);
  assert.equal(result, undefined);
  assert.equal(input.path, await realpath(harness.sessionFile));
});

test("a refused read names the paths that are allowed, so one retry can succeed", async (t) => {
  const harness = await createGuardHarness(t);
  const result = await harness.call(event("read", { path: harness.root }), harness.context);
  assert.equal(result.block, true);
  assert.match(result.reason, /禁止读取/);
  assert.ok(result.reason.includes(await realpath(harness.sessionFile)), result.reason);
  assert.match(result.reason, /不要填所在目录/);
});

test("memory session reads retain evidence and line offsets without replaying duplicate metadata", async (t) => {
  const h = await createGuardHarness(t);
  const result = h.handlers.get("tool_result")![0];
  const raw = [
    { type: "message", id: "a", message: { role: "user", content: [{ type: "text", text: "remember this" }] } },
    { type: "message", id: "b", parentId: "a", message: { role: "assistant", content: [
      { type: "thinking", thinking: "hidden".repeat(500) },
      { type: "toolCall", id: "c", name: "read", arguments: { path: "source" } },
    ] } },
    { type: "message", id: "d", message: { role: "toolResult", toolCallId: "c", toolName: "read",
      content: [{ type: "text", text: "evidence" }], details: { duplicate: "evidence".repeat(500) }, isError: false } },
    { type: "custom", customType: "provider", data: "metadata".repeat(500) },
    { type: "message", message: { role: "system", content: "instructions".repeat(500) } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + '\n{"partial"\n\n[Showing lines 1-6 of 300. Use offset=7 to continue.]';
  const read = async (path: string, limit?: number, text = raw) => {
    const input = { path, limit };
    assert.equal(await h.call(event("read", input), h.context), undefined);
    return result({ toolName: "read", input, content: [{ type: "text", text }], isError: false }, h.context);
  };
  const text = (await read(h.sessionFile)).content[0].text;
  const lines = text.split("\n");
  assert.equal(lines.length, raw.split("\n").length);
  assert.equal(JSON.parse(lines[0]).message.content[0].text, "remember this");
  assert.equal(JSON.parse(lines[1]).message.content[1].arguments.path, "source");
  assert.equal(JSON.parse(lines[2]).message.toolCallId, "c");
  assert.equal(JSON.parse(lines[2]).message.isError, false);
  assert.equal(text.match(/evidence/g)?.length, 1);
  assert.doesNotMatch(text, /hidden|metadata|instructions/);
  assert.deepEqual(lines.slice(5), raw.split("\n").slice(5));
  assert.equal(await read(h.sessionFile, 1), undefined);
  assert.equal(await read(h.memoryFile), undefined);
  const large = (await read(h.sessionFile, 3, "[Line 9 is 64KB, exceeds 50KB limit. Use bash: sed -n '9p' file]")).content[0].text;
  assert.match(large, /9.*grep/);
  assert.doesNotMatch(large, /bash/);
});
