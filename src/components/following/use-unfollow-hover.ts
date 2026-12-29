import { useState, type PointerEvent } from 'react';

/** A pointer can preview the inverse action without changing the saved
 * follow or its pressed state. Touch continues to show the current state. */
export function useUnfollowHover() {
  const [target, setTarget] = useState<string | null>(null);
  return (key: string, enabled: boolean) => {
    const preview = enabled && key === target;
    const leave = () => setTarget(current => current === key ? null : current);
    return {
      preview,
      // Keep the preview through pointer-down. Once the click commits,
      // a quick re-follow should settle on Following until the next hover.
      resetPreview: leave,
      events: {
        'data-unfollow-preview': preview || undefined,
        onPointerEnter(event: PointerEvent) {
          if (enabled && event.pointerType !== 'touch') setTarget(key);
        },
        onPointerLeave: leave,
        onPointerCancel: leave,
      },
    };
  };
}
