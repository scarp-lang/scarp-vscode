import * as path from 'node:path';
import { projectManifestGlob } from './projectManifest';
import { isWithinProject } from './projectChangeTracker';
import {
  ProjectDiskSnapshot, sameProjectDisk, snapshotProjectDisk
} from './projectDiskSnapshot';

export interface WatchDisposable { dispose(): void }
export type SourceWatchFactory = (
  root: string, pattern: string,
  changed: (filename: string, directoryRenamed?: boolean) => void
) => WatchDisposable;

interface TrackedProject {
  owner: string;
  snapshot: ProjectDiskSnapshot;
  watchers: WatchDisposable[];
  active: boolean;
}

/**
 * Watch only explicitly verified roots. Focus-time reconciliation hashes the
 * exact verified source snapshot to detect edits missed by filesystem events.
 * The oldest of at most eight roots is evicted with its stale diagnostics.
 */
export class ProjectWatchRegistry implements WatchDisposable {
  private readonly tracked = new Map<string, TrackedProject>();
  private reconciling: Promise<number> | undefined;

  constructor(
    private readonly factory: SourceWatchFactory,
    private readonly onEvicted: (root: string, owner: string) => void,
    private readonly maxProjects = 8,
    private readonly readSnapshot: (root: string) => Promise<ProjectDiskSnapshot> =
      snapshotProjectDisk
  ) {
    if (!Number.isSafeInteger(maxProjects) || maxProjects < 1) {
      throw new Error('Project watch limit must be a positive integer.');
    }
  }

  track(
    root: string, owner: string,
    changed: (filename: string, directoryRenamed?: boolean) => void,
    snapshot: ProjectDiskSnapshot
  ): void {
    const key = path.resolve(root);
    // Stage the complete replacement before touching an existing verified
    // watch. A temporary native/VS Code watcher failure must not silently
    // discard the previous verification baseline or evict another project.
    const candidate: TrackedProject = {
      owner, snapshot: new Map(snapshot), watchers: [], active: false
    };
    // Disposed FileSystemWatchers can still have queued events. A callback
    // belongs to its exact verification generation, not merely its root:
    // otherwise an old event can clear freshly reverified diagnostics.
    // Ignore synchronous events from partially constructed watchers too.
    const guardedChange = (filename: string, directoryRenamed = false): void => {
      if (candidate.active && this.tracked.get(key) === candidate &&
          isWithinProject(key, filename)) {
        changed(filename, directoryRenamed);
      }
    };
    try {
      candidate.watchers.push(this.factory(key, '**/*.srp', guardedChange));
      candidate.watchers.push(this.factory(key, projectManifestGlob, guardedChange));
    } catch (error) {
      for (const watcher of candidate.watchers) {
        try { watcher.dispose(); }
        catch { /* Preserve the original setup failure. */ }
      }
      throw error;
    }

    try {
      if (this.tracked.has(key)) {
        this.stopRoot(key);
      } else if (this.tracked.size >= this.maxProjects) {
        const [oldRoot, old] = this.tracked.entries().next().value as
          [string, TrackedProject];
        this.stopRoot(oldRoot);
        this.onEvicted(oldRoot, old.owner);
      }
      this.tracked.set(key, candidate);
      candidate.active = true;
    } catch (error) {
      // If notification of an eviction fails, do not leak the newly staged
      // native/VS Code watches or leave their callbacks eligible to run.
      candidate.active = false;
      if (this.tracked.get(key) === candidate) { this.tracked.delete(key); }
      for (const watcher of candidate.watchers) {
        try { watcher.dispose(); }
        catch { /* Preserve the original commit failure. */ }
      }
      throw error;
    }
  }

  /**
   * Compare completed verifications only when requested (e.g. focus regained).
   * Never invoke Scarp, reread non-verified roots, or mutate unrelated Problems.
   * Failed snapshots fail closed; disposed/replaced watches cannot be evicted
   * by an outdated in-flight reconciliation.
   */
  reconcile(): Promise<number> {
    if (this.reconciling) { return this.reconciling; }
    const work = this.reconcileOnce();
    this.reconciling = work;
    // Use both settlement branches to avoid an unhandled rejection if a
    // future reconciliation callback reports an unexpected error.
    const clear = () => {
      if (this.reconciling === work) { this.reconciling = undefined; }
    };
    void work.then(clear, clear);
    return work;
  }

  private async reconcileOnce(): Promise<number> {
    let invalidated = 0;
    for (const [root, item] of [...this.tracked.entries()]) {
      // Earlier snapshot awaits can yield to workspace removal, disposal,
      // eviction or a fresh verification. Do not even read a retired root.
      if (this.tracked.get(root) !== item) { continue; }
      let current = false;
      try {
        current = sameProjectDisk(item.snapshot, await this.readSnapshot(root));
      } catch {
        // Deleted directories, permissions and oversized trees are unsafe.
        current = false;
      }
      if (this.tracked.get(root) !== item || current) { continue; }
      this.stopRoot(root);
      this.onEvicted(root, item.owner);
      invalidated++;
    }
    return invalidated;
  }

  stopOwner(owner: string): void {
    for (const [root, item] of this.tracked) {
      if (item.owner === owner) { this.stopRoot(root); }
    }
  }

  stopRoot(root: string): void {
    const key = path.resolve(root);
    const item = this.tracked.get(key);
    if (!item) { return; }
    // Invalidate callback generations before releasing native resources:
    // watcher disposal is not guaranteed to drain already queued events.
    this.tracked.delete(key);
    item.active = false;
    for (const watcher of item.watchers) {
      try { watcher.dispose(); }
      catch { /* Release the remaining watches and keep stale events inert. */ }
    }
  }

  dispose(): void {
    for (const root of this.tracked.keys()) { this.stopRoot(root); }
  }
}
