/**
 * The licence as installers show it: each paragraph on one line, paragraphs
 * apart by a blank line. LICENSE is wrapped at 80 columns; the macOS
 * Installer and Inno Setup wrap text to their own width too, so the hard
 * breaks left every other line short.
 */
export function reflowLicence(text) {
  return (
    text
      .replace(/\r\n/g, '\n')
      .split(/\n\s*\n/)
      .map((p) => p.trim().replace(/\s*\n\s*/g, ' '))
      .filter(Boolean)
      .join('\n\n') + '\n'
  )
}
