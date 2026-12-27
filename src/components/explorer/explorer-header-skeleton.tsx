import { desktopPlatform, isDesktop } from '../../services/desktop.ts';

/**
 * The header before its entity: the tile, the name unless a link already gave
 * it, and the line under it. On the Mac it stays on top of the entity while it
 * dissolves (`leaving`; desktop-explorer.css, "The page arriving").
 */
export function HeaderSkeleton({ type, name, leaving = false }: { type: string; name: string; leaving?: boolean }) {
  const mac = desktopPlatform() === 'macos';
  return (
    <div className="ehc-main" aria-hidden={leaving || undefined} data-leaving={leaving ? '' : undefined}>
      {(isDesktop() || type !== 'project') && (
        <div className="ehc-visual-slot"><div className="ehc-icon ex-skel" /></div>
      )}
      <div className="ehc-info">
        {name
          ? <h1 className="ehc-name" style={{ margin: 0 }}>{name}</h1>
          : <div className="ex-skel ex-skel-name" />}
        {type === 'author' || type === 'institution' || (mac && type !== 'source')
          ? <div className="ex-skel ex-skel-sub ex-skel-sub--medium" />
          : <div className="ex-skel ex-skel-type" />}
      </div>
    </div>
  );
}

/** The Mac app's toolbar before its entity, which decides whether the list has an Authors tab. */
export function ToolbarSkeleton({ tabs, filters, leaving = false }: { tabs: number; filters: boolean; leaving?: boolean }) {
  return (
    <div className="explorer-toolbar explorer-toolbar--list" aria-hidden={leaving || undefined} data-leaving={leaving ? '' : undefined}>
      <div className={`ee-seg ex-skel ex-skel-seg${tabs > 1 ? '' : ' ex-skel-seg--one'}`} />
      <div className="ex-skel ex-skel-search" />
      {filters && <><div className="ex-skel ex-skel-filter" /><div className="ex-skel ex-skel-filter" /></>}
    </div>
  );
}
