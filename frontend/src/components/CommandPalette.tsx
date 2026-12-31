import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';

export interface CommandAction {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon?: React.ReactNode;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  actions: CommandAction[];
}

export default function CommandPalette({ open, onClose, actions }: CommandPaletteProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pressedOutsideRef = useRef(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open && !dialog.open) {
      setQuery('');
      setActiveIndex(0);
      dialog.showModal();
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const filtered = query.trim()
    ? actions.filter(
        (a) =>
          a.label.toLowerCase().includes(query.trim().toLowerCase()) ||
          a.group.toLowerCase().includes(query.trim().toLowerCase()) ||
          (a.hint || '').toLowerCase().includes(query.trim().toLowerCase())
      )
    : actions;

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const runAction = (action: CommandAction) => {
    onClose();
    action.run();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (filtered.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % filtered.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const chosen = filtered[activeIndex];
      if (chosen) runAction(chosen);
    }
  };

  const isPointerOutside = (e: React.PointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  if (!open) return null;

  // Group filtered actions preserving order
  const groups = Array.from(new Set(filtered.map((a) => a.group)));

  return (
    <dialog
      ref={dialogRef}
      className="ui-dialog cmd-dialog"
      aria-label="Command menu"
      {...({ closedby: 'any' } as Record<string, string>)}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={onClose}
      onPointerDown={(e) => {
        const d = dialogRef.current;
        if (!d || 'closedBy' in HTMLDialogElement.prototype) return;
        pressedOutsideRef.current = isPointerOutside(e, d);
      }}
      onPointerUp={(e) => {
        const d = dialogRef.current;
        if (!d || 'closedBy' in HTMLDialogElement.prototype) return;
        if (pressedOutsideRef.current && isPointerOutside(e, d)) onClose();
        pressedOutsideRef.current = false;
      }}
    >
      <div className="ui-dialog-surface" onKeyDown={handleKeyDown}>
        <div className="cmd-input-row">
          <Search size={15} className="text-muted" />
          <input
            ref={inputRef}
            type="text"
            className="cmd-input"
            placeholder="Jump to view, switch space, or run action..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <span className="kbd">Esc</span>
        </div>

        <div className="cmd-list" role="listbox" aria-label="Commands">
          {filtered.length === 0 ? (
            <div className="empty-state" style={{ padding: '1.75rem 1rem' }}>
              No matching commands.
            </div>
          ) : (
            groups.map((group) => (
              <div key={group}>
                <div className="cmd-group-label">{group}</div>
                {filtered
                  .filter((a) => a.group === group)
                  .map((action) => {
                    const flatIdx = filtered.indexOf(action);
                    const isActive = flatIdx === activeIndex;
                    return (
                      <button
                        key={action.id}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={`cmd-item ${isActive ? 'cmd-item--active' : ''}`}
                        onMouseEnter={() => setActiveIndex(flatIdx)}
                        onClick={() => runAction(action)}
                      >
                        <span className="cmd-item-left">
                          {action.icon}
                          <span>{action.label}</span>
                        </span>
                        {action.hint && <span className="text-mono text-muted">{action.hint}</span>}
                      </button>
                    );
                  })}
              </div>
            ))
          )}
        </div>

        <div className="cmd-footer">
          <span>Navigate with ↑ ↓ and Enter</span>
          <span>gws-jit</span>
        </div>
      </div>
    </dialog>
  );
}
