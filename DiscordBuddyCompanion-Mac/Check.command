#!/bin/zsh
# Diagnostic: checks the newest screenshots for DiscordBuddy markers, saves a
# crop of the top-left corner of each to the Desktop, and shows the log.
DEST="$HOME/Library/Application Support/DiscordBuddy"
JS="$DEST/DiscordBuddyCompanion.js"
OUT="$HOME/Desktop/DiscordBuddy-Check"
mkdir -p "$OUT"
for ROOT in "/Applications/World of Warcraft" "$HOME/Applications/World of Warcraft"; do
  for SHOTS in "$ROOT"/_*_/Screenshots(N); do
    [ -d "$SHOTS" ] || continue
    echo ""
    echo "== $SHOTS"
    ls -lt "$SHOTS" | head -6
    FILES=("${(@f)$(ls -t "$SHOTS"/*.(jpg|jpeg|png|tga)(N) 2>/dev/null | head -4)}")
    [ -n "$FILES" ] || continue
    osascript -l JavaScript "$JS" --check "${FILES[@]}"
    for F in "${FILES[@]}"; do
      H=$(sips -g pixelHeight "$F" 2>/dev/null | awk '/pixelHeight/{print $2}')
      W=$(sips -g pixelWidth "$F" 2>/dev/null | awk '/pixelWidth/{print $2}')
      [ -n "$H" ] && [ -n "$W" ] || continue
      sips -s format png --cropOffset 0 0 -c $(( H * 3 / 10 )) $(( W / 2 )) "$F" --out "$OUT/${F:t:r}-corner.png" >/dev/null 2>&1 || cp "$F" "$OUT/"
    done
  done
done
echo ""
echo "== companion.log (last 15 lines)"
tail -n 15 "$DEST/companion.log" 2>/dev/null
echo ""
echo "Corner crops saved to: $OUT"
echo ""
