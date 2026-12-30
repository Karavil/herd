import { homedir } from "node:os";
import { resolve } from "node:path";

export type ToolCall =
  | { readonly tool: "bash"; readonly input: { readonly command: string } }
  | { readonly tool: "edit" | "write" | "read"; readonly input: { readonly filePath: string } }
  | { readonly tool: "apply_patch"; readonly input: { readonly filePaths: readonly string[] } };

/** Commands that look after a session or a branch and do not work on the code. */
const CHORES = new Set(
  "gh git herd cd echo printf true false : sleep wait export set unset source . test [ [[ pwd date which type command exit for done fi esac }".split(" "),
);

/** Whether a tool call reads or changes the repository. A guess for bash, which leans to no. */
export function isRepositoryWork(call: ToolCall, repoDir: string): boolean {
  if (call.tool === "bash") return isRepositoryCommand(call.input.command, repoDir);
  const paths = call.tool === "apply_patch" ? call.input.filePaths : [call.input.filePath];
  return paths.some((path) => isInside(repoDir, resolvePath(repoDir, path)));
}

const resolvePath = (from: string, path: string): string => resolve(from, path.replace(/^~(?=\/|$)/, homedir()));

const isInside = (repoDir: string, path: string): boolean => path === repoDir || path.startsWith(repoDir + "/");

function isRepositoryCommand(command: string, repoDir: string): boolean {
  let directory = repoDir;
  for (const step of splitSteps(command)) {
    const [program = "", ...args] = step;
    if (program === "cd") directory = resolvePath(directory, args[0] ?? "~");
    if (CHORES.has(program.slice(program.lastIndexOf("/") + 1))) continue;
    const paths = args.filter((arg) => /^[~/]/.test(arg) && arg !== "/dev/null");
    const isWork = paths.length === 0 ? isInside(repoDir, directory) : paths.some((path) => isInside(repoDir, resolvePath(directory, path)));
    if (isWork) return true;
  }
  return false;
}

/** The words of each command in a script. Of a pipeline only the first command, which is where its data comes from. */
function splitSteps(script: string): string[][] {
  return script
    .replace(/<<-?\s*(["']?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)??\s*\2(?=\n|$)/g, "$3")
    .replace(/\\\n/g, " ")
    .replace(/(\bcd\s+)(["'])([^"'\s]*)\2/g, "$1$3")
    .replace(/'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g, "_")
    .replace(/(^|\s)#.*/g, "$1")
    .replace(/\d*>&\d/g, "")
    .replace(/\d*&?[<>]+/g, " ")
    .split(/\|\||[;&\n()`]+/)
    .map((step) => step.split("|")[0].replace(/^\s*(?:(?:then|do|else|if|while|until|!|\{|time|env|sudo|exec|\w+=\S*)(?:\s+|$))+/, ""))
    .map((step) => step.split(/\s+/).filter((word) => word !== ""))
    .filter((words) => words.length > 0);
}
