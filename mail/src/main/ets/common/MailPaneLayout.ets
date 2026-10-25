import Constants from './Constants'

// ContainerReader reports the actual destination size in vp, including when Navigation is split.
// Keep this policy independent of window-global breakpoints and of mailbox/editor state.
export class MailPaneLayout {
  static attachmentWidth(paneWidth: number): string {
    return Number.isFinite(paneWidth) && paneWidth >= Constants.BREAKPOINT_MD ? '48%' : '100%'
  }

  static editorHeight(paneHeight: number): number {
    if (!Number.isFinite(paneHeight) || paneHeight <= 0) { return 300 }
    return Math.max(240, Math.min(480, Math.floor(paneHeight * 0.45)))
  }
}
