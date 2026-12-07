#!/bin/zsh
# Removes DiscordBuddy Companion: stops it, deletes the LaunchAgent and its folder.
# Your WoW addon and its settings are not touched.
LABEL="com.discordbuddy.companion"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DEST="$HOME/Library/Application Support/DiscordBuddy"

echo ""
echo "Removing DiscordBuddy Companion..."
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
rm -f "$PLIST"
rm -rf "$DEST"
echo "Done. DiscordBuddy Companion has been removed."
echo "To stop posts entirely, also disable or delete the DiscordBuddy addon."
echo ""
