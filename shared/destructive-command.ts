// Shell commands that delete or overwrite something that cannot be restored
// (SV-12's "destructive" class). One list for the server's lead review, which
// never lets a lead approve one, and the approval card, which tints one so a
// `rm -rf` never looks like a harmless command (F5).

/** Lower-case names of tools that run a shell command. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "shell", "exec_command", "execute", "run_shell_command", "local_shell", "terminal", "run_terminal_cmd", "command"]);

export const DESTRUCTIVE_SHELL: readonly RegExp[] = [
  /(?:^|[;&|(]\s*|\b(?:sudo|xargs|exec)\s+)(?:rm|rmdir|unlink|shred|srm|trash)\b/,
  /\bfind\b[^;&|]*\s-(?:delete|exec\s+rm|execdir\s+rm)\b/,
  /\bgit\s+(?:rm\b|reset\s+--hard|clean\b|checkout\s+(?:--|\.)|restore\b|stash\s+(?:drop|clear)|filter-(?:branch|repo)|update-ref\s+-d|reflog\s+expire|gc\s+--prune|rebase\b|branch\s+(?:\S+\s+)*(?:-[dD]\b|--delete\b)|tag\s+(?:-d|--delete)\b)/,
  /\bgit\s+push\b[^;&|]*(?:\s--force\b|\s-f\b|\s--force-with-lease\b|\s--delete\b|\s-d\b|\s\+\S|\s:\S|--mirror\b|--prune\b)/,
  /\b(?:drop\s+(?:table|database|schema|index|view|collection|user)|truncate\s+table|delete\s+from|dropdatabase|flushall|flushdb)\b/i,
  /\b(?:dropdb|dropuser)\b/,
  /(?:^|[;&|]\s*)(?:dd|mkfs\S*|fdisk|diskutil\s+(?:erase|zero|reformat|partition)|truncate)\b/,
  /\bdocker\s+(?:rm|rmi|kill|system\s+prune|volume\s+(?:rm|prune)|image\s+prune|container\s+prune|network\s+rm|compose\s+down\s+-v)\b/,
  /\b(?:kubectl\s+delete|terraform\s+(?:destroy|apply)|helm\s+(?:uninstall|delete)|npm\s+unpublish|gh\s+repo\s+delete|pulumi\s+destroy)\b/,
  /\bmv\b[^;&|]*\s\/dev\/null\b|>\s*\/dev\/(?:sd|disk|nvme)/,
  /\b(?:pkill|killall)\b|(?:^|[;&|]\s*)kill\s+-9\b/,
];

/** Whether a shell command deletes, force-pushes or otherwise destroys. */
export function isDestructiveCommand(command: string): boolean {
  return DESTRUCTIVE_SHELL.some((pattern) => pattern.test(command));
}
