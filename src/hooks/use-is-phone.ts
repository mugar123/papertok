import useMediaQuery from './use-media-query.ts';

// Where a popover or a menu becomes a bottom sheet.
export default function useIsPhone() {
  return useMediaQuery('(max-width: 600px)');
}
