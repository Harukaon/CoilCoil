/**
 * A memory worker reads an already bounded slice of the session JSONL. Keep
 * one line per record, so read offsets and grep hits still refer to the file.
 * Only the worker's multi-line view changes. A targeted read with limit=1
 * can still inspect any complete record in its original form.
 */
export function memorySessionRead(text: string): string {
  return text.split("\n").map(compactEntry).join("\n");
}

function compactEntry(line: string): string {
  if (!line.startsWith("{")) {
    // Pi normally recommends a shell for a line larger than its read limit.
    // This worker has only file tools, so following that hint always fails.
    return line.replace(/^\[Line (\d+) is .+?, exceeds .+? limit\. Use bash: .+\]$/,
      "[第 $1 行超过读取上限。可用 grep 搜索本会话文件，继续读取请跳到下一行。]");
  }
  try {
    const entry = JSON.parse(line);
    const { type, id, parentId, timestamp, message } = entry;
    const meta = { type, id, parentId, timestamp };
    let view: object;
    if (type === "custom") {
      view = { ...meta, customType: entry.customType, omitted: true };
    } else if (type === "message" && message?.role === "system") {
      view = { ...meta, message: { role: "system", omitted: true } };
    } else if (type === "message" && ["user", "assistant", "toolResult"].includes(message?.role)) {
      const { role, content, toolCallId, toolName, isError, errorMessage, stopReason } = message;
      const visible = Array.isArray(content) ? content.map((part) => {
        if (part?.type === "text") return { type: "text", text: part.text };
        if (part?.type === "toolCall") return { type: "toolCall", id: part.id, name: part.name, arguments: part.arguments };
        if (["image", "thinking", "redactedThinking"].includes(part?.type)) return { type: part.type, omitted: true };
        return part;
      }) : content;
      view = { ...meta, message: { role, toolCallId, toolName, isError, errorMessage, stopReason, content: visible } };
    } else {
      return line;
    }
    return JSON.stringify(view);
  } catch {
    // Preserve partial records, unknown versions and the reader's continuation notice.
    return line;
  }
}
