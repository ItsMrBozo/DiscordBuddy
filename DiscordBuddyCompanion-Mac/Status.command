#!/bin/zsh
# Shows whether DiscordBuddy Companion is running and the last lines of its log.
LABEL="com.discordbuddy.companion"
DEST="$HOME/Library/Application Support/DiscordBuddy"
echo ""
if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then echo "Status: installed and loaded"; else echo "Status: NOT running (run Install.command)"; fi
echo ""
echo "Last log lines:"
tail -n 15 "$DEST/companion.log" 2>/dev/null || echo "(no log yet)"
echo ""
tail -n 5 "$DEST/launchd.log" 2>/dev/null
echo ""
