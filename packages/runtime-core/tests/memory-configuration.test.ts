import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  MemoryConfigurationSnapshot,
  MemorySettings,
} from "@coilcoil/runtime-protocol";
import { collectMemoryInputs, completeMemoryInputs } from "@coilcoil/workflow/extensions/memory-jottings.js";
import { resolveProjectMemoryPaths } from "@coilcoil/workflow/extensions/memory-storage.js";
import { CoilCoilRuntime } from "../src/index.js";

interface MemoryRuntime {
  agentDir: string;
  mcpCwd(cwd?: string): string;
  getMemoryConfiguration(cwd?: string): Promise<MemoryConfigurationSnapshot>;
  saveMemoryConfiguration(input: {
    settings: MemorySettings;
    globalContent: string;
    projectContent?: string;
    projectContents?: Array<{ filePath: string; content: string }>;
  }, cwd?: string): Promise<MemoryConfigurationSnapshot>;
  reloadActiveSessionResources(label?: string): void;
  ready(): Promise<{ getModel(provider: string, modelId: string): unknown; checkAuth(provider: string): Promise<unknown> }>;
}

test("memory configuration reads and saves global and project documents", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-memory-config-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const storageRoot = join(root, "memory");
  const project = join(root, "project");
  mkdirSync(join(project, ".git"), { recursive: true });
  const previousStorage = process.env.PI_PROJECT_MEMORY_DIR;
  process.env.PI_PROJECT_MEMORY_DIR = storageRoot;
  const runtime = Object.create(CoilCoilRuntime.prototype) as MemoryRuntime;
  runtime.agentDir = agentDir;
  runtime.mcpCwd = (cwd) => cwd ?? project;
  let reloads = 0;
  runtime.reloadActiveSessionResources = () => { reloads += 1; };

  try {
    const initial = await runtime.getMemoryConfiguration(project);
    assert.equal(initial.settings.projectMaxChars, 1_000);
    assert.equal(initial.settings.globalMaxChars, 2_000);
    assert.equal(initial.global.exists, false);
    assert.equal(initial.project?.exists, false);
    assert.deepEqual(initial.jottings, []);

    const settings: MemorySettings = {
      ...initial.settings,
      projectMaxChars: 1_500,
      globalMaxChars: 3_000,
      generationRules: "只保留稳定约定",
      autoSummarize: false,
    };
    const saved = await runtime.saveMemoryConfiguration({
      settings,
      globalContent: "用户偏好：中文回复。",
      projectContent: "项目约定：单文件不超过 600 行。",
    }, project);

    assert.deepEqual(saved.settings, settings);
    assert.equal(saved.global.content, "用户偏好：中文回复。");
    assert.equal(saved.project?.content, "项目约定：单文件不超过 600 行。");
    assert.equal(saved.global.contentChars, Array.from(saved.global.content).length);
    assert.equal(reloads, 1);
    assert.equal(existsSync(join(agentDir, "memory-settings.json")), true);
    assert.equal(readFileSync(saved.global.filePath, "utf8"), "用户偏好：中文回复。");
  } finally {
    if (previousStorage === undefined) delete process.env.PI_PROJECT_MEMORY_DIR;
    else process.env.PI_PROJECT_MEMORY_DIR = previousStorage;
  }
});

test("memory configuration lists every project in the store, not just the open one", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-memory-projects-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const storageRoot = join(root, "memory");
  const project = join(root, "project-open");
  mkdirSync(join(project, ".git"), { recursive: true });
  // Two projects this machine is not currently working in, one of them empty.
  mkdirSync(join(storageRoot, "project-old"), { recursive: true });
  writeFileSync(join(storageRoot, "project-old", "MEMORY.md"), "旧项目：只用 pnpm。");
  mkdirSync(join(storageRoot, "project-blank"), { recursive: true });
  const previousStorage = process.env.PI_PROJECT_MEMORY_DIR;
  process.env.PI_PROJECT_MEMORY_DIR = storageRoot;
  const runtime = Object.create(CoilCoilRuntime.prototype) as MemoryRuntime;
  runtime.agentDir = join(root, "agent");
  runtime.mcpCwd = (cwd) => cwd ?? project;
  runtime.reloadActiveSessionResources = () => undefined;

  try {
    const listed = await runtime.getMemoryConfiguration(project);
    assert.deepEqual(listed.projects.map((document) => document.projectName), ["project-old", "project-open"]);
    assert.equal(listed.projects.find((document) => document.projectName === "project-old")?.content, "旧项目：只用 pnpm。");
    // The open project is listed before it has a file, because it is the one the
    // user is most likely to write; a stored project with no file at all is not.
    assert.equal(listed.projects.find((document) => document.projectName === "project-open")?.exists, false);
    assert.equal(listed.project?.filePath, listed.projects.find((document) => document.projectName === "project-open")?.filePath);

    const target = listed.projects.find((document) => document.projectName === "project-old")!;
    const saved = await runtime.saveMemoryConfiguration({
      settings: listed.settings,
      globalContent: "",
      projectContents: [{ filePath: target.filePath, content: "旧项目：迁到 npm 了。" }],
    }, project);
    assert.equal(saved.projects.find((document) => document.projectName === "project-old")?.content, "旧项目：迁到 npm 了。");
    assert.equal(readFileSync(target.filePath, "utf8"), "旧项目：迁到 npm 了。");

    // A path the store never listed is refused, whatever it points at.
    const outside = join(root, "escape.md");
    await assert.rejects(
      runtime.saveMemoryConfiguration({
        settings: listed.settings,
        globalContent: "",
        projectContents: [{ filePath: outside, content: "不该写到这里" }],
      }, project),
      /未知的项目记忆/,
    );
    assert.equal(existsSync(outside), false);
  } finally {
    if (previousStorage === undefined) delete process.env.PI_PROJECT_MEMORY_DIR;
    else process.env.PI_PROJECT_MEMORY_DIR = previousStorage;
  }
});

test("memory bodies and the turn counter reach the panel", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-memory-entries-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const storageRoot = join(root, "memory");
  const project = join(root, "project-open");
  mkdirSync(join(project, ".git"), { recursive: true });
  const projectStore = join(storageRoot, "project-open");
  mkdirSync(join(projectStore, "memories"), { recursive: true });
  writeFileSync(join(projectStore, ".coilcoil-workspace.json"), JSON.stringify({
    version: 1, projectRoot: realpathSync(project), projectName: "project-open",
  }));
  writeFileSync(join(projectStore, "MEMORY.md"), "- [部署](memories/部署.md)：生产用 server-a\n");
  writeFileSync(join(projectStore, "memories", "部署.md"), "端口 8443");
  writeFileSync(
    join(projectStore, ".coilcoil-memory-state.json"),
    JSON.stringify({ version: 1, processedSessions: [], turnsSinceSummary: 7 }),
  );
  const previousStorage = process.env.PI_PROJECT_MEMORY_DIR;
  process.env.PI_PROJECT_MEMORY_DIR = storageRoot;
  const runtime = Object.create(CoilCoilRuntime.prototype) as MemoryRuntime;
  runtime.agentDir = join(root, "agent");
  runtime.mcpCwd = (cwd) => cwd ?? project;
  runtime.reloadActiveSessionResources = () => undefined;

  try {
    const listed = await runtime.getMemoryConfiguration(project);
    assert.equal(listed.settings.summarizeEveryTurns, 30);
    assert.equal(listed.turnsSinceSummary, 7);
    const entry = listed.projects.find((document) => document.kind === "entry");
    assert.equal(entry?.content, "端口 8443");
    // Bodies are read on demand, so they carry no injection budget of their own.
    assert.equal(entry?.maxChars, 0);
    assert.equal(listed.projects.find((document) => document.kind === "index")?.filePath, listed.project?.filePath);

    // A body edited in the panel is written back like any other memory file.
    const saved = await runtime.saveMemoryConfiguration({
      settings: { ...listed.settings, summarizeEveryTurns: 0 },
      globalContent: "",
      projectContents: [{ filePath: entry!.filePath, content: "端口 9443" }],
    }, project);
    assert.equal(readFileSync(entry!.filePath, "utf8"), "端口 9443");
    // An out-of-range interval is clamped rather than rejected.
    assert.equal(saved.settings.summarizeEveryTurns, 1);
  } finally {
    if (previousStorage === undefined) delete process.env.PI_PROJECT_MEMORY_DIR;
    else process.env.PI_PROJECT_MEMORY_DIR = previousStorage;
  }
});

test("workspace jottings stay separate from durable memory and global worker model settings are shared", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "coilcoil-memory-dream-"));
  const previousStorage = process.env.PI_PROJECT_MEMORY_DIR;
  process.env.PI_PROJECT_MEMORY_DIR = join(root, "memory");
  context.after(() => {
    if (previousStorage === undefined) delete process.env.PI_PROJECT_MEMORY_DIR;
    else process.env.PI_PROJECT_MEMORY_DIR = previousStorage;
    rmSync(root, { recursive: true, force: true });
  });
  const project = join(root, "workspace");
  mkdirSync(project, { recursive: true });
  const runtime = Object.create(CoilCoilRuntime.prototype) as MemoryRuntime;
  runtime.agentDir = join(root, "agent");
  runtime.mcpCwd = (cwd) => cwd ?? project;
  runtime.reloadActiveSessionResources = () => undefined;
  runtime.ready = async () => ({
    getModel: (provider, modelId) => provider === "claude-secondary" && modelId === "model/a" ? {} : undefined,
    checkAuth: async (provider) => provider === "claude-secondary" ? "configured" : undefined,
  });
  const initial = await runtime.getMemoryConfiguration(project);
  const notesDir = join(initial.project!.directory, "jottings");
  mkdirSync(notesDir, { recursive: true });
  writeFileSync(join(notesDir, "candidate.md"), "A provisional observation, not a durable fact.");
  const listed = await runtime.getMemoryConfiguration(project);
  assert.equal(listed.jottings?.length, 1);
  assert.equal(listed.jottings?.[0].kind, "jotting");
  assert.equal(listed.jottings?.[0].reviewStatus, "pending");
  assert.equal(listed.jottings?.[0].maxChars, 0);
  assert.ok(!listed.projects.some((document) => document.kind === "jotting"));
  const paths = await resolveProjectMemoryPaths(project, initial.storageRoot);
  const batch = await collectMemoryInputs(paths);
  writeFileSync(join(notesDir, "later.md"), "Written after the batch started");
  await completeMemoryInputs(paths, batch);
  const reviewed = await runtime.getMemoryConfiguration(project);
  assert.deepEqual(reviewed.jottings?.map((note) => [note.label, note.reviewStatus]), [
    ["candidate", "reviewed"], ["later", "pending"],
  ]);
  const settings = { ...listed.settings, workerProvider: "claude-secondary", workerModelId: "model/a" };
  const saved = await runtime.saveMemoryConfiguration({ settings, globalContent: "", projectContents: [
    { filePath: listed.jottings![0].filePath, content: "Corrected candidate" },
  ] }, project);
  assert.equal(readFileSync(listed.jottings![0].filePath, "utf8"), "Corrected candidate");
  assert.equal(saved.jottings?.[0].reviewStatus, "pending");
  writeFileSync(join(paths.projectMemoryDir, ".dream-inputs.json"), "{");
  const unreadable = await runtime.getMemoryConfiguration(project);
  assert.equal(unreadable.jottings?.[0].reviewStatus, "unknown");
  assert.equal(unreadable.jottings?.[0].content, "Corrected candidate");
  const another = join(root, "another-workspace");
  mkdirSync(another);
  assert.deepEqual((await runtime.getMemoryConfiguration(another)).settings, settings);
  await assert.rejects(runtime.saveMemoryConfiguration({
    settings: { ...settings, workerModelId: "removed" }, globalContent: "",
  }, project), /模型已不可用/);
  await assert.rejects(runtime.saveMemoryConfiguration({
    settings: { ...settings, workerModelId: undefined }, globalContent: "",
  }, project), /同时选择/);
});
