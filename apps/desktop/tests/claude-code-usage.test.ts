import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { ClaudeCodeUsageAccumulator, isValidTokenUsage, readClaudeCodeTokenUsage } from "../src/main/claude-code-usage.ts";
import { SSH_CLAUDE_HELPER_SOURCE } from "../src/main/claude-code-ssh-helper.ts";

const records = [
  { type: "assistant", message: { id: "m1", usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 500 } } },
  { type: "assistant", message: { id: "m1", usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 500 } } },
  { type: "assistant", message: { id: "m1", stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 500 } } },
  { type: "assistant", message: { id: "m1", usage: { input_tokens: 100, output_tokens: 99, cache_read_input_tokens: 500 } } },
  { type: "assistant", message: { id: "m2", stop_reason: "tool_use", usage: { input_tokens: 5, output_tokens: 10, cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 20 } } } },
  { type: "assistant", message: { id: "synthetic", model: "<synthetic>", usage: { output_tokens: 1000 } } },
  { type: "user", message: { id: "user", usage: { output_tokens: 1000 } } },
  { type: "assistant", message: { usage: { output_tokens: 1000 } } },
  { type: "assistant", message: { id: "invalid", usage: { output_tokens: -2, input_tokens: "20" } } },
  { type: "assistant", message: { id: "overflow", usage: { output_tokens: Number.MAX_SAFE_INTEGER } } },
];
const expected = { tokenUsage: { input: 105, output: 35, cacheRead: 500, cacheWrite: 50, total: 690 }, requestCount: 2 };

test("native and SSH usage use completed message snapshots once and preserve separate cache buckets", () => {
  const usage = new ClaudeCodeUsageAccumulator();
  for (const record of records) usage.accept(record);
  assert.deepEqual(usage.summary(), expected);
  const remote = spawnSync("python3", ["-c", "import sys,json; scope={'__name__':'usage_test'}; exec(json.loads(sys.stdin.readline()),scope); usage=scope['Usage'](); [usage.accept(r) for r in json.loads(sys.stdin.readline())]; print(json.dumps(usage.summary()))"], {
    input: `${JSON.stringify(SSH_CLAUDE_HELPER_SOURCE)}\n${JSON.stringify(records)}\n`, encoding: "utf8",
  });
  assert.equal(remote.status, 0, remote.stderr);
  assert.deepEqual(JSON.parse(remote.stdout), expected);
});

test("usage snapshots are isolated and malformed counters never create NaN or negative totals", () => {
  assert.equal(readClaudeCodeTokenUsage(null), undefined);
  assert.deepEqual(readClaudeCodeTokenUsage({ input_tokens: -1, output_tokens: Infinity, cache_read_input_tokens: "5", cache_creation_input_tokens: true }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
  const original = new ClaudeCodeUsageAccumulator();
  original.accept(records[0]!);
  const next = new ClaudeCodeUsageAccumulator(original);
  next.accept(records[1]!);
  assert.equal(original.summary().tokenUsage?.output, 1);
  assert.equal(next.summary().tokenUsage?.output, 30);
  assert.equal(isValidTokenUsage({ ...expected.tokenUsage, total: 1 }), false);
  assert.equal(isValidTokenUsage({ ...expected.tokenUsage, input: -1 }), false);
});

test("a remote transcript rewrite clears cached usage instead of retaining a previous total", () => {
  const remote = spawnSync("python3", ["-c", `import sys,json,tempfile,os
scope={'__name__':'usage_test'}
exec(json.loads(sys.stdin.readline()),scope)
records=json.loads(sys.stdin.readline())
with tempfile.TemporaryDirectory() as root:
    cwd=os.path.join(root,'work'); os.mkdir(cwd)
    config=os.path.join(root,'config'); path=os.path.join(config,'projects',scope['re'].sub(r'[^a-zA-Z0-9-]','-',cwd),'test.jsonl')
    os.makedirs(os.path.dirname(path))
    with open(path,'w') as out:
        for record in records: out.write(json.dumps(record)+'\\n')
    history=scope['History']({'remoteCwd':cwd,'configDirectory':config},'test')
    before,_=history.read()
    with open(path,'w') as out: out.write(json.dumps({'type':'user','message':{'content':'rewritten'}})+'\\n')
    after,_=history.read()
    print(json.dumps([before.get('tokenUsage'),after.get('tokenUsage'),after.get('requestCount')]))
`], { input: `${JSON.stringify(SSH_CLAUDE_HELPER_SOURCE)}\n${JSON.stringify(records)}\n`, encoding: "utf8" });
  assert.equal(remote.status, 0, remote.stderr);
  assert.deepEqual(JSON.parse(remote.stdout), [expected.tokenUsage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, 0]);
});

test("SSH accounting reads new usage past large inherited history and exports no conversation content", () => {
  const remote = spawnSync("python3", ["-c", `import sys,json,tempfile,os,datetime,time
scope={'__name__':'usage_test'}
exec(json.loads(sys.stdin.readline()),scope)
with tempfile.TemporaryDirectory() as root:
    cwd=os.path.join(root,'work'); os.mkdir(cwd)
    config=os.path.join(root,'config'); project=os.path.join(config,'projects',scope['re'].sub(r'[^a-zA-Z0-9-]','-',cwd)); os.makedirs(project)
    path=os.path.join(project,'test.jsonl')
    old={'type':'user','sessionId':'test','cwd':cwd,'timestamp':'2026-01-01T00:00:00Z','message':{'content':'PRIVATE_CONTENT'*100}}
    with open(path,'w') as out:
        for _ in range(3500): out.write(json.dumps(old)+'\\n')
    history=scope['History']({'remoteCwd':cwd,'configDirectory':config},'test'); history.begin_accounting()
    current=datetime.datetime.now(datetime.timezone.utc).isoformat()
    own={'type':'assistant','sessionId':'test','cwd':cwd,'timestamp':current,'message':{'id':'owned','model':'claude-sonnet','stop_reason':'end_turn','content':'PRIVATE_CONTENT','usage':{'input_tokens':100,'output_tokens':20}}}
    with open(path,'a') as out: out.write(json.dumps(own)+'\\n')
    child=os.path.join(project,'test','subagents'); os.makedirs(child)
    own['message']['id']='child'
    with open(os.path.join(child,'agent-child.jsonl'),'w') as out: out.write(json.dumps(own)+'\\n')
    history.read(); history.drain_accounting()
    print(json.dumps(history.take_accounting()))
`], { input: `${JSON.stringify(SSH_CLAUDE_HELPER_SOURCE)}\n`, encoding: "utf8" });
  assert.equal(remote.status, 0, remote.stderr);
  assert.equal(remote.stdout.includes("PRIVATE_CONTENT"), false);
  const rows = JSON.parse(remote.stdout);
  assert.deepEqual(rows.map((row: { messageId: string }) => row.messageId).sort(), ["child", "owned"]);
  assert.equal(rows.some((row: { subagent: boolean }) => row.subagent), true);
});
