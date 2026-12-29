// Snap items fill the scrollport. clientHeight rounds it to an integer,
// which can put a later paper several pixels away from its actual edge.
export function feedHeight(feed: HTMLElement) {
  return feed.getBoundingClientRect().height || feed.clientHeight;
}
