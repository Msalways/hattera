/** What a bot working on a project's files is told about scripts. Code fed to
 * an interpreter cannot be checked by a rule (hard-stops.ts), so where actions
 * are checked it waits for the owner; the same code in a file does not. Every
 * step reads the whole conversation again, so the file and its run belong in
 * one. A new file, because some engines start both calls at once: a run that
 * came first then finds no file, instead of an older one's answer. */
export const SCRIPT_NOTE = "Edit files with your file-editing tools, and write a file of several lines with your file-writing tool, not a heredoc. To run code of your own, write it to a new file and run that file in the same step: first the file, then the command. Put checks that belong together in one such file. A script fed to an interpreter or a shell (a heredoc, or code after -c or -e) may stop and wait for the owner's approval.";
