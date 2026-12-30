import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The scopes of Capy Drive, from the one that the most agents share to the one that the fewest do. */
const DRIVE_SCOPES = [/^org-/, /^project-(?!user-)/, /^project-user-/, /^user-/];
const OWNER_WRITE = 0o200;

/** Where herd keeps runs when HERD_DIR is not set. The herd program finds the same place, in src/drive.blood. */
export const findRuns = (): string => findDriveRuns() || join(homedir(), ".herd/runs");

/** Empty on a machine that has no Capy Drive. */
export function findDriveRuns(): string {
  const drives = join(homedir(), ".capy/drive");
  const names = listDirectory(drives).sort();
  for (const scope of DRIVE_SCOPES) {
    const name = names.find((name) => scope.test(name) && isWritableDirectory(join(drives, name)));
    if (name !== undefined) return join(drives, name, ".herd/runs");
  }
  return "";
}

function listDirectory(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function isWritableDirectory(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isDirectory() && (stat.mode & OWNER_WRITE) !== 0;
  } catch {
    return false;
  }
}
