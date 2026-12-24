export function portraitCrop(width: number, height: number, zoom: number, horizontal: number, vertical: number) {
  if (![width, height, zoom, horizontal, vertical].every(Number.isFinite) || width < 144 || height < 144) {
    throw new Error('Choose a photo at least 144 pixels wide and tall.');
  }
  const side = Math.min(width, height) / Math.max(1, Math.min(3, zoom));
  if (side < 144) throw new Error('Zoom out to keep the photo sharp.');
  return {
    x: (width - side) * Math.max(0, Math.min(1, horizontal)),
    y: (height - side) * Math.max(0, Math.min(1, vertical)),
    side, output: Math.min(512, Math.floor(side)),
  };
}
