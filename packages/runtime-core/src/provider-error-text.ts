const LONG_WAIT = /Server requested (\d+)s retry delay/i;

/**
 * 服务商要求等很久（通常是订阅额度用完）时，把原始报错换成用户能直接行动的一句话。
 * 其他报错原样返回；原文始终留在会话文件和诊断日志里。
 */
export function providerErrorText(message: string, failedAt: number): string {
  const seconds = Number(LONG_WAIT.exec(message)?.[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return message;
  const resetsAt = new Intl.DateTimeFormat("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(failedAt + seconds * 1000);
  return `模型额度已用完，预计 ${resetsAt} 恢复。可切换其他模型继续。`;
}
