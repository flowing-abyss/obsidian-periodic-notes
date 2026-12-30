import sortBy from "lodash/sortBy";
import type { Moment } from "moment";
import {
  App,
  Component,
  normalizePath,
  parseFrontMatterEntry,
  TAbstractFile,
  TFile,
  TFolder,
  type CachedMetadata,
} from "obsidian";

import { DEFAULT_FORMAT } from "./constants";
import type PeriodicNotesPlugin from "./main";
import { getLooselyMatchedDate } from "./parser";
import { getDateInput } from "./settings/validation";
import {
  granularities,
  type CalendarSet,
  type Granularity,
  type PeriodicConfig,
} from "./types";
import { getPossibleFormats } from "./utils";

export type MatchType = "filename" | "frontmatter" | "date-prefixed";

export interface PeriodicNoteMatchMatchData {
  /* where was the date found */
  matchType: MatchType;
  /* XXX: keep ZK matches in the cache, should this be separate from formats with HH:mm in them? */
  /* just collect this for now, not 100% sure how it will be used. */
  exact: boolean;
  // other ideas of match data:
  // - filename without date (unparsed tokens)
  // - time?: string
}

function compareGranularity(a: Granularity, b: Granularity) {
  const idxA = granularities.indexOf(a);
  const idxB = granularities.indexOf(b);
  if (idxA === idxB) return 0;
  if (idxA < idxB) return -1;
  return 1;
}

export interface PeriodicNoteCachedMetadata {
  calendarSet: string;
  filePath: string;
  date: Moment;
  granularity: Granularity;
  canonicalDateStr: string;

  /* "how" the match was made */
  matchData: PeriodicNoteMatchMatchData;
}

function isInFolder(file: TFile, folder: string | undefined): boolean {
  const path = normalizePath(folder || "/");
  return path === "/" || path === "" || file.path.startsWith(`${path}/`);
}

export class PeriodicNotesCache extends Component {
  // Map the full filename to
  public cachedFiles: Map<string, Map<string, PeriodicNoteCachedMetadata>>;
  private disposed = false;

  constructor(readonly app: App, readonly plugin: PeriodicNotesPlugin) {
    super();
    this.cachedFiles = new Map();

    this.app.workspace.onLayoutReady(() => {
      if (this.disposed) return;
      console.info("[Periodic Notes] initializing cache");
      this.initialize();
      this.registerEvent(this.app.vault.on("create", this.resolve, this));
      this.registerEvent(this.app.vault.on("rename", this.resolveRename, this));
      this.registerEvent(this.app.vault.on("delete", this.resolveDelete, this));
      this.registerEvent(
        this.app.metadataCache.on("changed", this.resolveChangedMetadata, this)
      );
      this.registerEvent(
        this.app.workspace.on("periodic-notes:settings-updated", this.reset, this)
      );
    });
  }

  onunload(): void {
    this.disposed = true;
    this.cachedFiles.clear();
  }

  public reset(): void {
    console.info("[Periodic Notes] reseting cache");
    this.cachedFiles.clear();
    this.initialize();
  }

  public initialize(): void {
    const visited = new Set<TFile>();
    const recurseChildren = (rootFolder: TAbstractFile | null) => {
      if (!(rootFolder instanceof TFolder)) return;
      for (const c of rootFolder.children) {
        if (c instanceof TFile && !visited.has(c)) {
          visited.add(c);
          this.resolve(c);
        } else if (c instanceof TFolder) {
          recurseChildren(c);
        }
      }
    };

    for (const calendarSet of this.plugin.calendarSetManager.getCalendarSets()) {
      const activeGranularities = granularities.filter((g) => calendarSet[g]?.enabled);
      for (const granularity of activeGranularities) {
        const config = calendarSet[granularity] as PeriodicConfig;
        const rootFolder = this.app.vault.getAbstractFileByPath(
          normalizePath(config.folder || "/")
        );

        recurseChildren(rootFolder);
      }
    }
  }

  private resolveChangedMetadata(
    file: TFile,
    _data: string,
    cache: CachedMetadata
  ): void {
    if (this.app.vault.getAbstractFileByPath(file.path) !== file) return;
    this.resolve(file, cache);
  }

  private resolveRename(file: TAbstractFile, oldPath: string): void {
    if (file instanceof TFile) {
      this.resolve(file, undefined, oldPath);
    } else if (file instanceof TFolder) {
      for (const child of file.children) {
        this.resolveRename(child, `${oldPath}/${child.name}`);
      }
      this.removePath(oldPath, true);
    }
  }

  private removePath(path: string, folder = false): void {
    for (const cache of this.cachedFiles.values()) {
      cache.delete(path);
      if (!folder) continue;
      for (const filePath of cache.keys()) {
        if (filePath.startsWith(`${path}/`)) cache.delete(filePath);
      }
    }
  }

  private resolveDelete(file: TAbstractFile): void {
    const previous = this.find(file.path);
    if (file instanceof TFolder) {
      for (const child of file.children) this.resolveDelete(child);
    }
    this.removePath(file.path, file instanceof TFolder);
    if (previous) this.app.workspace.trigger("periodic-notes:resolve", previous.granularity, file);
  }

  private resolve(
    file: TAbstractFile,
    metadata?: CachedMetadata,
    oldPath?: string
  ): void {
    if (!(file instanceof TFile)) return;
    let changed = oldPath ? this.find(oldPath) : undefined;
    if (file.extension === "md") {
      const cache = metadata ?? this.app.metadataCache.getFileCache(file);
      for (const calendar of this.plugin.calendarSetManager.getCalendarSets()) {
        const previous = this.cachedFiles.get(calendar.id)?.get(file.path);
        const renamed = !cache && oldPath ? this.find(oldPath, calendar.id) : null;
        const match = this.match(file, calendar, cache?.frontmatter, previous, renamed);
        if (match === previous) continue;
        if (match) this.set(calendar.id, file.path, match);
        else this.cachedFiles.get(calendar.id)?.delete(file.path);
        changed = match ?? previous;
      }
    }
    if (oldPath && oldPath !== file.path) this.removePath(oldPath);

    // Consumers read the cache synchronously. Publish only after every set
    // has its final match, including any frontmatter overrides.
    if (changed) {
      const period = this.find(file.path) ?? changed;
      this.app.workspace.trigger("periodic-notes:resolve", period.granularity, file);
    }
  }

  private match(
    file: TFile,
    calendar: CalendarSet,
    frontmatter: CachedMetadata["frontmatter"],
    previous: PeriodicNoteCachedMetadata | undefined,
    renamed: PeriodicNoteCachedMetadata | null
  ): PeriodicNoteCachedMetadata | undefined {
    const periods = granularities.filter(
      (g) => calendar[g]?.enabled && isInFolder(file, calendar[g]?.folder)
    );
    if (!periods.length) return;

    // Obsidian may not have moved the metadata cache yet on rename.
    if (renamed?.matchData.matchType === "frontmatter" && periods.includes(renamed.granularity)) {
      return { ...renamed, filePath: file.path };
    }

    const entry = (
      granularity: Granularity,
      date: Moment,
      matchType: MatchType,
      exact = true
    ): PeriodicNoteCachedMetadata => ({
      calendarSet: calendar.id,
      filePath: file.path,
      date,
      granularity,
      canonicalDateStr: date.toISOString(),
      matchData: { exact, matchType },
    });

    for (const period of periods) {
      const value = parseFrontMatterEntry(frontmatter, period);
      if (typeof value !== "string") continue;
      const date = window.moment(value, DEFAULT_FORMAT[period], true);
      if (!date.isValid()) continue;
      if (
        previous?.matchData.matchType === "frontmatter" &&
        previous.granularity === period &&
        previous.date.isSame(date)
      ) return previous;
      return entry(period, date, "frontmatter");
    }

    // Renames and settings changes invalidate filename matches separately.
    if (previous?.matchData.matchType === "filename") return previous;
    for (const period of periods) {
      const formats = getPossibleFormats(calendar, period);
      const date = window.moment(getDateInput(file, formats[0], period), formats, true);
      if (date.isValid()) return entry(period, date, "filename");
    }

    const loose = getLooselyMatchedDate(file.basename);
    if (loose) return entry(loose.granularity, loose.date, "filename", false);
  }

  /**
   *
   * Get a periodic note from the cache
   *
   * @param calendarSet
   * @param granularity
   * @param targetDate
   */
  public getPeriodicNote(
    calendarSet: string,
    granularity: Granularity,
    targetDate: Moment
  ): TFile | null {
    const metadata = this.cachedFiles.get(calendarSet);
    if (metadata) {
      for (const [filePath, cacheData] of metadata) {
        if (
          cacheData.granularity === granularity &&
          cacheData.matchData.exact === true &&
          cacheData.date.isSame(targetDate, granularity)
        ) {
          const file = this.app.vault.getAbstractFileByPath(filePath);
          if (file instanceof TFile) return file;
        }
      }
    }

    return null;
  }

  /**
   *
   * Get all periodic notes from the cache
   *
   * @param calendarSet
   * @param granularity
   * @param targetDate
   * @param includeFinerGranularities?
   */
  public getPeriodicNotes(
    calendarSet: string,
    granularity: Granularity,
    targetDate: Moment,
    includeFinerGranularities = false
  ): PeriodicNoteCachedMetadata[] {
    const matches: PeriodicNoteCachedMetadata[] = [];
    const metadata = this.cachedFiles.get(calendarSet);
    if (metadata) {
      for (const [, cacheData] of metadata) {
        if (
          (granularity === cacheData.granularity ||
            (includeFinerGranularities &&
              compareGranularity(cacheData.granularity, granularity) <= 0)) &&
          cacheData.date.isSame(targetDate, granularity)
        ) {
          matches.push(cacheData);
        }
      }
    }

    return matches;
  }

  private set(
    calendarSet: string,
    filePath: string,
    metadata: PeriodicNoteCachedMetadata
  ) {
    let cache = this.cachedFiles.get(calendarSet);
    if (!cache) {
      cache = new Map();
      this.cachedFiles.set(calendarSet, cache);
    }

    cache.set(filePath, metadata);
  }

  public isPeriodic(targetPath: string, granularity?: Granularity): boolean {
    for (const [, calendarSetCache] of this.cachedFiles) {
      const metadata = calendarSetCache.get(targetPath);
      if (!metadata) continue;

      if (!granularity) return true;
      if (granularity && granularity === metadata.granularity) {
        return true;
      }
    }

    return false;
  }

  public find(
    filePath: string | undefined,
    calendarSet?: string
  ): PeriodicNoteCachedMetadata | null {
    if (!filePath) return null;

    // If a calendar set is passed, only check there
    if (calendarSet) {
      const cache = this.cachedFiles.get(calendarSet);
      return cache?.get(filePath) ?? null;
    }

    // Otherwise, check all calendar sets, starting with the active one
    const activeCache = this.cachedFiles.get(
      this.plugin.calendarSetManager.getActiveId()
    );
    const metadata = activeCache?.get(filePath);
    if (metadata) {
      return metadata;
    }

    // ... all other caches
    for (const [, calendarSetCache] of this.cachedFiles) {
      const metadata = calendarSetCache.get(filePath);
      if (metadata) {
        return metadata;
      }
    }
    return null;
  }

  public findAdjacent(
    calendarSet: string,
    filePath: string,
    direction: "forwards" | "backwards"
  ): PeriodicNoteCachedMetadata | null {
    const currMetadata = this.find(filePath, calendarSet);
    if (!currMetadata) return null;

    const granularity = currMetadata.granularity;
    const cache = this.cachedFiles.get(calendarSet)?.values() ?? [];

    const sortedCache = sortBy(
      Array.from(cache).filter((m) => m.granularity === granularity),
      ["canonicalDateStr"]
    );
    const activeNoteIndex = sortedCache.findIndex((m) => m.filePath === filePath);

    const offset = direction === "forwards" ? 1 : -1;
    return sortedCache[activeNoteIndex + offset];
  }
}
