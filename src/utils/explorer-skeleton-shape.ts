/**
 * Whether the page carries an Authors tab beside Papers.
 *
 * The one place this is decided, called by both the live tab strip and the
 * skeleton that stands in for it — the alternative is two copies of the test,
 * which is exactly how the skeleton came to promise a tab the page would not
 * render.
 *
 * `entity` is optional because the skeleton has to answer this question before
 * there is one. Only the topic types can be narrowed by it: a topic that is a
 * local or free-text query has no author index behind it, and that flag does
 * not exist until the entity resolves. Everything else is decided by `type`.
 */
export function hasAuthorsTab(type: string|undefined, entity: { _localTopic?: boolean; _queryTopic?: boolean } | null = null) {
  // A project's papers come from OpenAIRE, which indexes participants rather
  // than authors — so despite being an organisation-shaped page like an
  // institution, it has no Authors tab either.
  if (type === 'author' || type === 'project') return false;
  if (entity?._localTopic || entity?._queryTopic) return false;
  return true;
}

/** The loading layout follows the route; optional enrichment grows it later. */
export function explorerSkeletonShape(type: string|undefined) {
  const project = type === 'project';
  return {
    tabs: hasAuthorsTab(type) ? 2 : 1,
    sheet: project || type === 'institution' || type === 'topic',
    aside: project ? 'summary' : 'none',
    stats: project ? 2 : 4,
    impact: type === 'author' || type === 'institution',
  };
}
