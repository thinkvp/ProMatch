-- Uninstall ProMatch.app: removes ProMatch from this Mac.
--
-- Built by scripts/package-mac.mjs (osacompile, ad-hoc signed) and put in
-- /Applications/ProMatch by the installer's postinstall, so it opens without
-- a Gatekeeper prompt. It removes:
--   - the panel (the UXP plugin), through Adobe's plugin installer, as the
--     signed-in user (UXP plugins are per user);
--   - with the administrator password: the effect, the kept .ccx, the CEP
--     panel of versions before 0.4, the installer's receipt, and
--     /Applications/ProMatch with this app in it.
-- Sessions (~/Library/Application Support/ProMatch) and the LUTs saved
-- beside projects are kept, as on Windows.

property appTitle : "Uninstall ProMatch"
property effectPath : "/Library/Application Support/Adobe/Common/Plug-ins/7.0/MediaCore/ProMatch.plugin"
property ccxFolder : "/Library/Application Support/ProMatch"
property cepFolder : "/Library/Application Support/Adobe/CEP/extensions/ProMatch"
property appsFolder : "/Applications/ProMatch"
property receipt : "com.promatch.pkg"
property agentPath : "/Library/Application Support/Adobe/Adobe Desktop Common/RemoteComponents/UPI/UnifiedPluginInstallerAgent/UnifiedPluginInstallerAgent.app/Contents/MacOS/UnifiedPluginInstallerAgent"
property pluginName : "ProMatch"
-- What test builds before 0.4 called it: removed too.
property previewName : "ProMatch (UXP)"
property pluginId : "com.promatch.uxp"

-- While a shell command runs, the app can't redraw (a spinning cursor), and
-- a dialog shown afterwards could open behind other windows. So: a progress
-- window says what it's doing, each dialog brings the app to the front, and
-- Adobe's installer gets at most a minute.
on run
	activate
	display dialog "Remove ProMatch from this Mac?" & return & return & "This removes the ProMatch panel and the ProMatch effect. Your ProMatch sessions and the LUTs saved beside your projects are kept." buttons {"Cancel", "Remove"} default button "Remove" cancel button "Cancel" with title appTitle with icon caution

	-- Premiere and Media Encoder hold the effect open while they run.
	repeat while adobeRunning()
		activate
		display dialog "Quit Premiere Pro and Adobe Media Encoder, then click Try Again." buttons {"Cancel", "Try Again"} default button "Try Again" cancel button "Cancel" with title appTitle with icon caution
	end repeat

	set progress total steps to 2
	set progress completed steps to 0
	set progress description to appTitle
	set progress additional description to "Removing the panel from Premiere Pro..."

	-- The panel, as you: Adobe's plugin installer keeps track of it. In the
	-- background, given 60 seconds, so a hang can't stop the uninstall.
	set agent to quoted form of agentPath
	try
		do shell script "[ -x " & agent & " ] || exit 0; ( " & agent & " --remove " & quoted form of pluginName & "; " & agent & " --remove " & quoted form of previewName & " ) >/dev/null 2>&1 & pid=$!; i=0; while kill -0 $pid 2>/dev/null && [ $i -lt 60 ]; do sleep 1; i=$((i+1)); done; kill $pid 2>/dev/null; exit 0"
	end try

	-- Everything else is in folders shared by all users: one password prompt.
	set progress completed steps to 1
	set progress additional description to "Removing the ProMatch effect..."
	set toRemove to quoted form of effectPath & " " & quoted form of ccxFolder & " " & quoted form of cepFolder & " " & quoted form of appsFolder
	activate
	try
		do shell script "rm -rf " & toRemove & "; /usr/sbin/pkgutil --forget " & receipt & " >/dev/null 2>&1; exit 0" with administrator privileges
	on error errorText number errorNumber
		-- -128: the password prompt was cancelled.
		activate
		if errorNumber is not -128 then display dialog "ProMatch could not be removed:" & return & errorText buttons {"OK"} default button "OK" with title appTitle with icon stop
		return
	end try
	set progress completed steps to 2

	set message to "ProMatch has been removed."
	if panelStillThere() then set message to message & return & return & "The panel is still listed for Premiere: remove it in the Creative Cloud app (Stock & Marketplace > Plugins > Manage plugins)."
	activate
	display dialog message buttons {"OK"} default button "OK" with title appTitle
end run

-- Premiere Pro or Media Encoder running (any version). Process names are cut
-- to 16 characters ("Adobe Premiere P"), so the pattern matches their start.
on adobeRunning()
	try
		do shell script "/usr/bin/pgrep '^Adobe (Premiere|Media Enc)' >/dev/null"
		return true
	on error
		return false
	end try
end adobeRunning

-- The plugin's folder for this user, if Adobe's installer couldn't remove it.
on panelStillThere()
	try
		do shell script "ls -d \"$HOME/Library/Application Support/Adobe/UXP/Plugins/External/\"" & pluginId & "_* >/dev/null 2>&1"
		return true
	on error
		return false
	end try
end panelStillThere
