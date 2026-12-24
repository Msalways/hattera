/** What a bot working on a project's files is told about scripts. Code fed to
 * an interpreter cannot be checked by a rule (hard-stops.ts), so each one
 * waits for the owner, and most of them only edit a file. */
export const SCRIPT_NOTE = "Edit files with your file-editing tools, and write a file of several lines with your file-writing tool, not a heredoc. A script fed to an interpreter or a shell (a heredoc, or code after -c or -e) always waits for the owner's approval, so use one only when the task truly needs to run code.";
