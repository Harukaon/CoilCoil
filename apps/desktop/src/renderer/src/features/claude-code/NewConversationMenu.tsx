import { Asterisk, MessageSquarePlus, Plus, Server } from "lucide-react";
import type { ClaudeCodeAvailability } from "../../../../shared/claude-code";
import { ActionMenu } from "../../ui/ActionMenu";

export function NewConversationMenu({ label, availability, onCoil, onClaude, onClaudeSsh }: {
  label: string;
  availability?: ClaudeCodeAvailability;
  onCoil(): void;
  onClaude(): void;
  onClaudeSsh?(): void;
}): React.JSX.Element {
  return <ActionMenu className="new-conversation-menu" align="start"
    trigger={<button className="project-action" type="button" aria-label={label}><Plus size={14} /></button>}
    items={[
      { id: "coil", label: "Coil 对话", icon: <MessageSquarePlus size={13} />, onSelect: onCoil },
      { id: "claude", label: "Claude Code", icon: <Asterisk className="claude-code-brand-icon" size={13} />, disabled: !availability?.available, onSelect: onClaude },
      ...(onClaudeSsh ? [{ id: "claude-ssh", label: "Claude Code（SSH）", icon: <Server size={13} />, onSelect: onClaudeSsh }] : []),
    ]}
    footer={!availability?.available ? availability?.reason ?? "正在检测本机 Claude Code…" : undefined} />;
}
