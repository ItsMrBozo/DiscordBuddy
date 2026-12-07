#!/bin/zsh
# Installs DiscordBuddy Companion for the current macOS user (no admin needed):
#   * copies DiscordBuddyCompanion.js to ~/Library/Application Support/DiscordBuddy
#   * adds a LaunchAgent so it runs in the background whenever you log in
#   * starts it now
cd "$(dirname "$0")"

DEST="$HOME/Library/Application Support/DiscordBuddy"
PLIST="$HOME/Library/LaunchAgents/com.discordbuddy.companion.plist"
LABEL="com.discordbuddy.companion"

echo ""
echo "Installing DiscordBuddy Companion..."

mkdir -p "$DEST" "$HOME/Library/LaunchAgents"
cp DiscordBuddyCompanion.js "$DEST/DiscordBuddyCompanion.js"
xattr -d com.apple.quarantine "$DEST/DiscordBuddyCompanion.js" 2>/dev/null || true

# stop an older copy (when updating)
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
sleep 1

cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key><string>$LABEL</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/bin/osascript</string>
        <string>-l</string>
        <string>JavaScript</string>
        <string>$DEST/DiscordBuddyCompanion.js</string>
    </array>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
    <key>ThrottleInterval</key><integer>30</integer>
    <key>StandardOutPath</key><string>$DEST/launchd.log</string>
    <key>StandardErrorPath</key><string>$DEST/launchd.log</string>
</dict>
</plist>
PLISTEOF

# bootstrap can fail with "Input/output error" while the old copy is still stopping: retry
for i in 1 2 3 4 5; do
  if launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null; then break; fi
  sleep 2
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  if [ "$i" = 5 ]; then echo "Could not start the background service. Try logging out and back in."; fi
done

echo ""
echo "Done. DiscordBuddy Companion is running in the background and will start when you log in."
echo ""
echo "Next, in World of Warcraft:"
echo "  1. Type /buddy"
echo "  2. Paste your Discord webhook URL and click Set"
echo "  3. Click Save & Reload, then Send test post"
echo ""
echo "Log file: $DEST/companion.log"
echo "To remove it later, run Uninstall.command."
echo ""
