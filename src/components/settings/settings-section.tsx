import { useId, type ComponentProps, type ReactNode } from 'react';
import type { Icon } from '@phosphor-icons/react/lib';
import { isDesktop } from '../../services/desktop.ts';
import { Button } from '../ui/button.tsx';
import { Label } from '../ui/label.tsx';
import { Switch } from '../ui/switch.tsx';

export function SettingsSwitch({ label, hint, ...props }: {
  label: string;
  hint: string;
} & Pick<ComponentProps<typeof Switch>, 'checked' | 'disabled' | 'aria-disabled' | 'onCheckedChange'>) {
  const id = useId();
  return (
    <Label className="profile-switch">
      <span className="profile-switch-copy">
        <span className="profile-switch-label" id={id}>{label}</span>
        <span className="profile-switch-hint" id={`${id}-hint`}>{hint}</span>
      </span>
      <Switch className="settings-toggle" aria-labelledby={id} aria-describedby={`${id}-hint`} {...props} />
    </Label>
  );
}

/** A section's serif title over its one line, shared by the settings pages. */
export function SectionHeading({ id, title, description, tabIndex }: { id: string; title: string; description?: string; tabIndex?: number }) {
  return (
    <div className="settings-section-heading">
      <h2 id={id} tabIndex={tabIndex}>{title}</h2>
      {description && <p>{description}</p>}
    </div>
  );
}

/** On the Mac, keep the service and its status together under Connections. */
export function ConnectionRow({ id, title, mark, description, details, children }: {
  id: string;
  title: string;
  mark: ReactNode;
  description: string;
  details?: ReactNode;
  children: ReactNode;
}) {
  if (isDesktop()) {
    return (
      <div className="settings-row settings-connection">
        <span className="settings-connection-mark" aria-hidden="true">{mark}</span>
        <div className="settings-row-content">
          <h3 id={id}>{title}</h3>
          <p aria-live="polite">{description}</p>
          {details}
        </div>
        {children}
      </div>
    );
  }
  return (
    <section className="settings-section" aria-labelledby={id}>
      <SectionHeading id={id} title={title} description={description} />
      <div className="settings-list">
        <div className="settings-row settings-row-side">
          <div className="settings-row-content">
            <h3 className="settings-method-name">{mark}{title}</h3>
            {details}
          </div>
          {children}
        </div>
      </div>
    </section>
  );
}

/**
 * A row's action. The visible text is short because the row's heading says
 * what it acts on; the accessible name repeats that subject, and starts with
 * the visible text so speech input can still reach it (WCAG 2.5.3).
 */
export function RowAction({ label, text = label, Icon, variant = 'outline', ...props }: ComponentProps<typeof Button> & { label: string; text?: string; Icon: Icon }) {
  return (
    <Button variant={variant} size="sm" className="settings-row-action" aria-label={label === text ? undefined : label} {...props}>
      <Icon size={15} aria-hidden="true" />
      {text}
    </Button>
  );
}
