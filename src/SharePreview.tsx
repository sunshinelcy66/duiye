import { useEffect, useId, useRef } from "react";

type ShareField = { label: string; value: string };

export function SharePreview({
  open,
  fields,
  note,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  open: boolean;
  fields: ShareField[];
  note: string;
  confirmLabel?: string;
  onConfirm?: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && typeof dialog.showModal === "function") dialog.showModal();
    else if (!open && typeof dialog.close === "function") dialog.close();
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      className="share-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      onClick={(event) => { if (event.target === dialogRef.current) onClose(); }}
    >
      <div className="share-dialog-inner">
        <p className="dialog-kicker"><span aria-hidden="true" />分享预览</p>
        <h2 id={titleId}>另一页只会有这些内容。</h2>
        <div className="shared-lines">
          {fields.filter(field => field.value.trim()).map(field => (
            <div key={field.label}><span>{field.label}</span><p>{field.value}</p></div>
          ))}
        </div>
        <p className="dialog-note">{note}</p>
        <div className="dialog-actions">
          <button className="secondary-button" type="button" autoFocus onClick={onClose}>回去修改</button>
          {confirmLabel && onConfirm && <button className="primary-button" type="button" onClick={() => { onConfirm(); onClose(); }}>{confirmLabel}</button>}
        </div>
      </div>
    </dialog>
  );
}
