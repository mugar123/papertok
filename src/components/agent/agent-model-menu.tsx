import { CaretUp } from '@phosphor-icons/react/dist/csr/CaretUp';
import type { AgentSessionValue } from '../../context/agent-session-context.ts';
import { AGENT_NAMES } from '../../context/agent-session-context.ts';
import type { AgentId, AgentModel, AgentStatus } from '../../models/agent-bridge.ts';
import { Button } from '../ui/button.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroupLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuTrigger } from '../ui/dropdown-menu.tsx';
import AgentLogo from './agent-logo.tsx';
import './agent-model-menu.css';

/** Why an agent in the menu cannot answer yet. */
const AGENT_STATE_LABEL: Record<Exclude<AgentStatus['state'], 'ready'>, string> = {
  checking: 'Checking',
  signed_out: 'Signed out',
  not_installed: 'Not installed',
  error: 'Not ready',
};

interface AgentModelMenuProps {
  /** The agents the reader turned on. */
  enabled: AgentStatus[];
  /** The agent that answers the next prompt. */
  current: AgentId | null;
  /** The reader's last pick per agent. */
  pickedModels: AgentSessionValue['settings']['models'];
  /** The trigger's text: the answering model's name, or why there is none. */
  label: string;
  disabled: boolean;
  title: string;
  /** `model` is '' for the agent's own default. Choosing another agent's row switches to that agent. */
  onChoose: (agent: AgentId, model: string) => void;
}

function pickedModel(status: AgentStatus, pickedModels: AgentModelMenuProps['pickedModels']): AgentModel | null {
  return status.models?.find(model => model.id === pickedModels[status.id]) ?? null;
}

/** Meta after a name, read as part of the row's name after a comma. */
function Meta({ children }: { children: string }) {
  return <><span className="visually-hidden">, </span><span className="ag-model-meta">{children}</span></>;
}

/** The agent's own default first, then each model it lists; a named model needs the agent ready. */
function ModelChoices({ status }: { status: AgentStatus }) {
  const fallback = status.models?.find(model => model.isDefault)?.name;
  return (
    <>
      <DropdownMenuRadioItem value="" disabled={status.state === 'not_installed'} closeOnClick>
        <span className="ag-model-name">Default</span>
        {fallback && <Meta>{fallback}</Meta>}
      </DropdownMenuRadioItem>
      {status.models?.map(model => (
        <DropdownMenuRadioItem key={model.id} value={model.id} disabled={status.state !== 'ready'} closeOnClick>
          <span className="ag-model-name">{model.name}</span>
        </DropdownMenuRadioItem>
      ))}
    </>
  );
}

/**
 * The foot's model menu. The answering agent's models fill the menu; each
 * other agent the reader turned on is one row that opens its models beside it.
 */
export function AgentModelMenu({ enabled, current, pickedModels, label, disabled, title, onChoose }: AgentModelMenuProps) {
  const answering = enabled.find(status => status.id === current) ?? null;
  const others = enabled.filter(status => status !== answering);
  const value = answering ? (pickedModel(answering, pickedModels)?.id ?? '') : null;
  const modelName = `Model: ${label}${current ? `, ${AGENT_NAMES[current]}` : ''}`;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        render={<Button type="button" variant="ghost" size="sm" className="ag-agent" focusableWhenDisabled aria-label={modelName} title={disabled ? title : modelName} />}
      >
        {current && <AgentLogo agent={current} size={14} />}
        <span>{current && label === 'Default model' ? AGENT_NAMES[current] : label}</span>
        <CaretUp size={12} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="ag-model-menu" positionerClassName="ag-menu-positioner" side="top" aria-label="Model">
        {answering && (
          <DropdownMenuRadioGroup value={value} onValueChange={(next: string) => { if (next !== value) onChoose(answering.id, next); }}>
            <DropdownMenuGroupLabel>
              <AgentLogo agent={answering.id} size={12} />
              <span className="ag-model-name">{AGENT_NAMES[answering.id]}</span>
              {answering.state !== 'ready' && <Meta>{AGENT_STATE_LABEL[answering.state]}</Meta>}
            </DropdownMenuGroupLabel>
            <ModelChoices status={answering} />
          </DropdownMenuRadioGroup>
        )}
        {answering && others.length > 0 && <DropdownMenuSeparator />}
        {others.map((status) => {
          const meta = status.state === 'ready'
            ? (pickedModel(status, pickedModels) ?? status.models?.find(model => model.isDefault))?.name
            : AGENT_STATE_LABEL[status.state];
          return (
            <DropdownMenuSub key={status.id}>
              <DropdownMenuSubTrigger disabled={status.state === 'not_installed'}>
                <AgentLogo agent={status.id} size={14} />
                <span className="ag-model-name">{AGENT_NAMES[status.id]}</span>
                {meta && <Meta>{meta}</Meta>}
              </DropdownMenuSubTrigger>
              <DropdownMenuContent className="ag-model-menu" positionerClassName="ag-menu-positioner" side="inline-end" align="start" sideOffset={4} alignOffset={-5}>
                <DropdownMenuRadioGroup value={null} onValueChange={(next: string) => onChoose(status.id, next)}>
                  <ModelChoices status={status} />
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenuSub>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
