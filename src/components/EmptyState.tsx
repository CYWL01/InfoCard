import { Clipboard } from "../lib/phosphor-icons";

interface EmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  sub: string;
  action?: React.ReactNode;
}

export default function EmptyState({ icon, title, sub, action }: EmptyStateProps) {
  return (
    <div className="empty-state">
      <div className="empty-icon">{icon ?? <Clipboard size={28} />}</div>
      <div className="empty-title">{title}</div>
      <div className="empty-sub">{sub}</div>
      {action}
    </div>
  );
}