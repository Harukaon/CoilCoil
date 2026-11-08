import * as Popover from "@radix-ui/react-popover";
import { useState, type ReactElement, type ReactNode } from "react";
import "./action-menu.css";

export interface ActionMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  onSelect(): void;
}

/** Shared compact action menu for workspace and inspector creation controls. */
export function ActionMenu({ trigger, items, footer, align = "end", className = "" }: {
  trigger: ReactElement;
  items: ActionMenuItem[];
  footer?: ReactNode;
  align?: "start" | "center" | "end";
  className?: string;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild>{trigger}</Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className={`action-menu-popover ${className}`.trim()} role="menu" side="bottom" align={align} sideOffset={5} collisionPadding={8}>
        {items.map(item => <button key={item.id} type="button" role="menuitem" disabled={item.disabled}
          onClick={() => { setOpen(false); item.onSelect(); }}>{item.icon}<span>{item.label}</span></button>)}
        {footer ? <div className="action-menu-note">{footer}</div> : null}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
