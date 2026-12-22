import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateProcessHealth,
  ProcessHealthMonitor,
  safeUrlOrigin,
  type BrowserTabOwnerInfo,
  type ProcessMetricSample,
} from "../src/main/process-health.ts";

test("safeUrlOrigin strips paths, query params, and secrets while retaining origin", () => {
  assert.equal(safeUrlOrigin("https://etax.chinatax.gov.cn/login?token=secret#hash"), "https://etax.chinatax.gov.cn");
  assert.equal(safeUrlOrigin("http://localhost:3000/api?key=123"), "http://localhost:3000");
  assert.equal(safeUrlOrigin("about:blank"), "about:blank");
  assert.equal(safeUrlOrigin("file:///Users/hao/secret.txt"), "file");
  assert.equal(safeUrlOrigin("not a url"), undefined);
});

test("evaluateProcessHealth attributes high CPU to matching browser tab origin and emits alert", () => {
  const metrics: ProcessMetricSample[] = [
    { pid: 100, type: "Browser", cpuPercent: 5.2, memoryKB: 180 * 1024 },
    { pid: 200, type: "Tab", cpuPercent: 96.4, memoryKB: 420 * 1024 },
    { pid: 300, type: "GPU", cpuPercent: 12.1, memoryKB: 200 * 1024 },
  ];
  const tabs: BrowserTabOwnerInfo[] = [
    { tabId: "tab-1", owner: "user", throttled: false, unresponsive: true, origin: "https://etax.example.com", pid: 200 },
    { tabId: "tab-2", owner: "agent", throttled: true, unresponsive: false, origin: "https://docs.example.com", pid: 201 },
  ];

  const { snapshot, alertReason } = evaluateProcessHealth(metrics, tabs);
  assert.equal(snapshot.browserTabCount, 2);
  assert.equal(snapshot.throttledTabCount, 1);
  assert.equal(snapshot.unresponsiveTabCount, 1);
  assert.equal(snapshot.hotProcesses.length, 1);
  assert.equal(snapshot.hotProcesses[0]?.tabOrigin, "https://etax.example.com");
  assert.equal(snapshot.hotProcesses[0]?.tabUnresponsive, true);
  assert.match(alertReason ?? "", /high_process_cpu:Tab\(https:\/\/etax\.example\.com\)=96\.4%/);
});

test("ProcessHealthMonitor logs immediate warn on spike and periodic info heartbeat otherwise", () => {
  const logs: Array<{ level: string; event: string; data: Record<string, unknown> }> = [];
  let cpu = 10;
  const monitor = new ProcessHealthMonitor({
    sample: () => [{ pid: 1, type: "Tab", cpuPercent: cpu, memoryKB: 128 * 1024 }],
    browserTabs: () => [{ tabId: "t1", owner: "agent", throttled: false, unresponsive: false, origin: "https://example.com", pid: 1 }],
    log: (level, event, data) => logs.push({ level, event, data }),
    heartbeatEvery: 3,
  });

  monitor.runOnce();
  monitor.runOnce();
  assert.equal(logs.length, 0, "normal samples stay silent until heartbeat interval");

  monitor.runOnce();
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.level, "info");
  assert.equal(logs[0]?.event, "health_heartbeat");

  cpu = 92;
  monitor.runOnce();
  assert.equal(logs.length, 2);
  assert.equal(logs[1]?.level, "warn");
  assert.equal(logs[1]?.event, "high_resource_usage");
});
