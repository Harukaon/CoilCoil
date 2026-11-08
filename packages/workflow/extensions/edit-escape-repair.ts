/**
 * edit 参数里的字面转义还原。
 *
 * 问题：一部分 edit 调用把非 ASCII 字符写成了字面的 `图`（六个字符），或者
 * `�` 变成换页符加 `fffd`。文件里存的是原字符，oldText 就永远匹配不上。
 * 8–11 月的会话日志里，anthropic 接入的 Opus 5.5 改中文记忆文件有 46% 失败，
 * 一半以上的 oldText 带这种转义；同一模型走 cc2 几乎没有，所以更像是传输链路
 * 而不是模型本身的问题，根因还没定位。
 *
 * 做法：只有 oldText 原样在文件里找不到、解码后却能找到时才改写这一处，并对
 * 同一处的 newText 做同样的解码——同一次调用里 oldText 被多编码了一层，newText
 * 也是。文件本身就含 `—` 这类源码转义时，原样匹配会先成功，不会被误改。
 * 会话里保存的工具调用参数不受影响，仍是模型原始发来的内容，便于以后追根因。
 */

const UNICODE_ESCAPE = /\\u([0-9a-fA-F]{4})/g;
// `�` 在流里丢了 `u` 被解析成 `\f` + `fffd` 的形态，日志里出现过 14 次。
const FORM_FEED_ESCAPE = /\f([0-9a-fA-F]{4})/g;

export function decodeLiteralEscapes(text: string): string {
  const decode = (_match: string, hex: string): string => String.fromCharCode(Number.parseInt(hex, 16));
  return text.replace(UNICODE_ESCAPE, decode).replace(FORM_FEED_ESCAPE, decode);
}

function toLF(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

function trimLineEnds(text: string): string {
  return text.split("\n").map((line) => line.trimEnd()).join("\n");
}

function occursIn(content: string, text: string): boolean {
  const lfContent = toLF(content);
  const lfText = toLF(text);
  return lfContent.includes(lfText) || trimLineEnds(lfContent).includes(trimLineEnds(lfText));
}

interface ReplaceEdit {
  oldText: string;
  newText: string;
}

function isReplaceEdit(value: unknown): value is ReplaceEdit {
  return typeof value === "object" && value !== null
    && typeof (value as ReplaceEdit).oldText === "string"
    && typeof (value as ReplaceEdit).newText === "string";
}

/**
 * 就地改写 `input.edits` 里需要还原的那几处，返回改写了几处。
 * `content` 是文件当前内容（去不去 BOM 都行，BOM 不会出现在 oldText 里）。
 */
export function repairEscapedEdits(content: string, input: Record<string, unknown>): number {
  const edits = input.edits;
  if (!Array.isArray(edits)) return 0;
  let repaired = 0;
  for (const edit of edits) {
    if (!isReplaceEdit(edit) || occursIn(content, edit.oldText)) continue;
    const decodedOld = decodeLiteralEscapes(edit.oldText);
    if (decodedOld === edit.oldText || !occursIn(content, decodedOld)) continue;
    edit.oldText = decodedOld;
    edit.newText = decodeLiteralEscapes(edit.newText);
    repaired += 1;
  }
  return repaired;
}
