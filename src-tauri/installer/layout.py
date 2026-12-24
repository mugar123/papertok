from pathlib import Path
import plistlib

app = Path(defines["app"])
artwork = Path(defines["artwork"])
files = [str(app)]
symlinks = {"Applications": "/Applications"}
info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
icon = str(app / "Contents/Resources" / info["CFBundleIconFile"])
background = str(artwork / "dmg-background.tiff")
window_rect = ((180, 120), (660, 400))
icon_locations = {app.name: (180, 232), "Applications": (480, 232)}
icon_size = 128
text_size = 12
format = "UDZO"
