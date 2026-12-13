// Desktop entries have two escaping layers, neither of which is a shell.
// Quote the executable and argument separately so spaces in $HOME are safe.
import { join } from 'node:path'
const current = process.argv[2]
if (/[\r\n]/.test(current)) throw Error('Unsupported home directory')
const escape = (s) => s.replaceAll('\\', '\\\\')
const quote = (s) => '"' + escape(s.replace(/["$\x60\\]/g, '\\$&').replaceAll('%', '%%')) + '"'
const exec = quote(process.execPath) + ' ' + quote(join(current, 'scripts/linux/desktop.js'))
console.log(`[Desktop Entry]
Type=Application
Name=Storybench Next
Comment=Plan and review videos and slide decks
Icon=${escape(join(current, 'web/mark.svg'))}
Exec=${exec}
Terminal=false
StartupNotify=false
Categories=AudioVideo;Video;
Actions=Library;Quit;

[Desktop Action Library]
Name=Show Library
Exec=${exec} library

[Desktop Action Quit]
Name=Quit
Exec=${exec} quit`)
