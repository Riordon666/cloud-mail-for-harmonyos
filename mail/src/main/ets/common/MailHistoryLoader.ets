import { MailChange, MailItem } from './MailModels'
import { MailPage, MailService } from './MailService'
import { SessionService } from './SessionService'

export enum MailHistoryKind {
  Inbox,
  Sent,
  Starred
}

// The cursor and in-flight generation belong to one instance/session. A cancelled
// or old-session response must never replace data for the newly selected account.
export class MailHistoryLoader {
  items: MailItem[] = []
  total: number = -1
  hasMore: boolean = true
  stalled: boolean = false
  loading: boolean = false
  private cursor: number = 0
  private generation: number = 0
  private scope: string = ''
  private kind: MailHistoryKind
  private requireFullBodies: boolean = false
  private reconcileRequested: boolean = false
  private reconciling: boolean = false

  constructor(kind: MailHistoryKind) {
    this.kind = kind
  }

  static sessionKey(): string {
    const email: string = AppStorage.get<string>('authEmail') || ''
    const revision: number = AppStorage.get<number>('sessionRevision') || 0
    return SessionService.getActiveInstanceId() + '|' + SessionService.getApiBaseUrl() + '|' + email + '|' + revision
  }

  reset(requireFullBodies: boolean = false): void {
    this.cancel()
    this.scope = MailHistoryLoader.sessionKey()
    this.requireFullBodies = requireFullBodies
    this.items = []
    this.total = -1
    this.cursor = 0
    this.hasMore = true
    this.stalled = false
    this.reconcileRequested = false
    this.reconciling = false
  }

  cancel(): void {
    this.generation++
    this.loading = false
  }

  replaceItems(items: MailItem[]): void {
    if (this.cursor === 0 && this.loading) {
      return
    }
    this.items = items.slice()
  }

  async loadNext(): Promise<boolean> {
    if (this.loading || !this.hasMore || this.scope !== MailHistoryLoader.sessionKey()) {
      return false
    }
    const generation: number = this.generation
    const revision: number = AppStorage.get<number>('mailRevision') || 0
    const requestedCursor: number = this.cursor
    this.loading = true
    try {
      const page: MailPage = await this.fetchPage()
      if (generation !== this.generation || this.scope !== MailHistoryLoader.sessionKey()) {
        return false
      }
      const progressing: boolean = page.nextCursor > 0 &&
        (requestedCursor === 0 || page.nextCursor < requestedCursor)
      // During a rescan, cached older rows remain visible. Reconcile only the
      // slice just verified by the server, then continue through cached pages
      // until the new cursor chain is complete (duplicates are not a stall).
      let retained: MailItem[] = this.items.slice()
      if (this.reconciling && requestedCursor > 0 &&
        (progressing || (page.items.length === 0 && !page.hasMore))) {
        retained = retained.filter((item: MailItem): boolean => item.id >= requestedCursor ||
          (page.hasMore && item.id < page.nextCursor))
      }
      const seen: Set<number> = new Set<number>()
      retained.forEach((item: MailItem) => { seen.add(item.id) })
      const merged: MailItem[] = retained.slice()
      page.items.forEach((item: MailItem) => {
        if (!seen.has(item.id)) {
          seen.add(item.id)
          merged.push(item)
        }
      })
      this.stalled = page.items.length > 0 && (page.nextCursor <= 0 ||
        (requestedCursor > 0 && page.nextCursor >= requestedCursor) ||
        (!this.reconciling && merged.length === this.items.length))
      if (page.hasMore && page.items.length === 0) {
        this.stalled = true
      }
      if (this.reconciling) { merged.sort((left: MailItem, right: MailItem): number => right.id - left.id) }
      this.items = merged
      this.total = page.total
      this.cursor = page.nextCursor
      this.hasMore = page.hasMore && !this.stalled
      if (!this.hasMore) { this.reconciling = false }
      this.applyChangesAfter(revision)
      return true
    } catch (err) {
      if (generation === this.generation && this.scope === MailHistoryLoader.sessionKey()) {
        const requestError: Error = err as Error
        throw requestError
      }
      return false
    } finally {
      if (generation === this.generation) {
        this.loading = false
      }
    }
  }

  applyChangesAfter(revision: number): boolean {
    const latest: number = AppStorage.get<number>('mailRevision') || 0
    if (latest <= revision) { return false }
    const changes: MailChange[] = MailService.changesSince(revision)
    let expected: number = revision + 1
    let refresh: boolean = false
    for (const change of changes) {
      if (change.revision !== expected) { refresh = true; this.reconcileRequested = true }
      expected = change.revision + 1
      if (change.scope !== this.scope) { continue }
      const exists: boolean = this.items.some((item: MailItem) => item.id === change.emailId)
      if (change.kind === 'delete' || (change.kind === 'star' && !change.value && this.kind === MailHistoryKind.Starred)) {
        this.items = this.items.filter((item: MailItem) => item.id !== change.emailId)
        if (exists && this.total >= 0) { this.total = Math.max(0, this.total - 1) }
      } else if (change.kind === 'read' || change.kind === 'star') {
        this.items = this.items.map((item: MailItem) => {
          if (item.id !== change.emailId) { return item }
          const next: MailItem = item.copy()
          if (change.kind === 'read') { next.unread = false } else { next.starred = change.value }
          return next
        })
        if (change.kind === 'star' && change.value && this.kind === MailHistoryKind.Starred && !exists) {
          // The newly starred message can be older than the first page, or even
          // older than a previously completed cursor. A head-only merge misses it.
          refresh = true
          this.reconcileRequested = true
        }
      } else if (change.kind !== 'send' || this.kind === MailHistoryKind.Sent) {
        refresh = true
      }
    }
    if (expected <= latest) { this.reconcileRequested = true }
    return refresh || expected <= latest
  }

  async refreshHead(): Promise<boolean> {
    if (this.scope !== MailHistoryLoader.sessionKey()) { return false }
    this.cancel()
    const generation: number = this.generation
    const revision: number = AppStorage.get<number>('mailRevision') || 0
    this.loading = true
    try {
      const page: MailPage = await this.fetchPage(0)
      if (generation !== this.generation || this.scope !== MailHistoryLoader.sessionKey()) { return false }
      const seen: Set<number> = new Set<number>()
      const merged: MailItem[] = []
      const overlaps: boolean = page.items.some((fresh: MailItem): boolean =>
        this.items.some((cached: MailItem): boolean => fresh.id === cached.id))
      const restartCursor: boolean = this.cursor === 0 || this.reconcileRequested ||
        (this.items.length > 0 && !overlaps)
      // The refreshed head is authoritative down to its last ID. Older pages
      // stay in memory, but items deleted remotely from the refreshed slice do not.
      const older: MailItem[] = page.hasMore ? this.items.filter((item: MailItem) => item.id < page.nextCursor) : []
      for (const item of page.items.concat(older)) {
        if (!seen.has(item.id)) { seen.add(item.id); merged.push(item) }
      }
      this.items = merged
      this.total = page.total
      if (restartCursor || !page.hasMore) {
        this.cursor = page.nextCursor
        this.hasMore = page.hasMore
        this.reconciling = page.hasMore && older.length > 0
      }
      this.stalled = page.hasMore && (page.items.length === 0 || page.nextCursor <= 0)
      if (this.stalled) { this.hasMore = false }
      this.reconcileRequested = false
      this.applyChangesAfter(revision)
      return true
    } finally {
      if (generation === this.generation) { this.loading = false }
    }
  }

  private async fetchPage(cursor: number = this.cursor): Promise<MailPage> {
    if (this.kind === MailHistoryKind.Sent) {
      return MailService.loadSentPage(cursor)
    }
    if (this.kind === MailHistoryKind.Starred) {
      return MailService.loadStarredPage(cursor)
    }
    return MailService.loadInboxPage(cursor, this.requireFullBodies)
  }
}
